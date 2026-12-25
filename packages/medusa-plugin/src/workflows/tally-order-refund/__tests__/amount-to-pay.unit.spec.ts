import { readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

const src = path.resolve(__dirname, '../../..')
const implementation = path.join(src, 'workflows/tally-order-refund/execute.ts')
const gate = 'amountToPayMessage'
const amountMarker = '\u0001'
const substitution = (node: ts.Node) => /minor|major|amount|total|remaining|owed/i.test(node.getText()) ? amountMarker : '\u0002'
const isSum = (node: ts.Node): node is ts.BinaryExpression => ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken

function literalText(node: ts.Node): string {
  if (ts.isStringLiteralLike(node)) return node.text
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(span => substitution(span.expression) + span.literal.text).join('')
  if (ts.isParenthesizedExpression(node)) return literalText(node.expression)
  if (isSum(node)) return literalText(node.left) + literalText(node.right)
  return substitution(node)
}

function namesAmountToPay(text: string) {
  return /still to pay|amount to pay|left to pay|remaining to pay|give the customer/i.test(text) ||
    text.split(/\.(?: |$)/).some(sentence => sentence.includes(amountMarker) && /refund it in medusa admin|refund only|pay the customer/i.test(sentence))
}

function inspect(file: string, source: string) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const violations: string[] = [], checked = new Set<ts.Node>()
  let gateTexts = 0, firstAwait: string | undefined
  function visit(node: ts.Node, owner = '') {
    if (ts.isFunctionDeclaration(node)) owner = node.name?.text ?? ''
    const inGate = file === implementation && owner === gate
    if (inGate && firstAwait === undefined && ts.isAwaitExpression(node)) {
      firstAwait = ts.isCallExpression(node.expression) ? node.expression.expression.getText() : ''
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      let group: ts.Node = node
      while (isSum(group.parent) || ts.isParenthesizedExpression(group.parent)) group = group.parent
      if (!checked.has(group) && namesAmountToPay(literalText(group))) {
        if (inGate) gateTexts++
        else if (file !== implementation || owner !== 'repaymentRefusal') violations.push(`${file}: ${group.getText()}`)
      }
      checked.add(group)
    }
    ts.forEachChild(node, child => visit(child, owner))
  }
  visit(tree)
  return { violations, gateTexts, firstAwait }
}

it('keeps every amount to pay behind the repayment check', () => {
  const files = ts.sys.readDirectory(src, ['.ts', '.tsx'], ['**/__tests__/**'])
  expect(files).toContain(implementation)
  for (const file of files) {
    const { violations, gateTexts, firstAwait } = inspect(file, readFileSync(file, 'utf8'))
    expect(violations).toEqual([])
    if (file === implementation) {
      expect(gateTexts).toBeGreaterThan(0)
      expect(firstAwait).toBe('repaymentRefusal')
    }
  }
})

it.each([
  ["'Still ' + 'to pay: ' + remaining", 1],
  ['`For ${part.totalMinor}, ` + `refund it in Medusa Admin.`', 1],
  ['`For payment ${payment.id}, refund it in Medusa Admin.`', 0],
  ['`Total ${part.totalMinor}. Refund only on payment ${payment.id}.`', 0],
] as const)('checks the amount and instruction in %s', (expression, count) => {
  expect(inspect(implementation, `function elsewhere() { return ${expression} }`).violations).toHaveLength(count)
})
