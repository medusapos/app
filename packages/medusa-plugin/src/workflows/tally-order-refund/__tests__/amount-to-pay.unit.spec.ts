import { readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

const src = path.resolve(__dirname, '../../..')
const implementation = path.join(src, 'workflows/tally-order-refund/execute.ts')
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

function namesAmountToPay(sentence: string) {
  return /still to pay|amount to pay|left to pay|remaining to pay|give the customer/i.test(sentence) ||
    /\b(?:pay|hand|give back|refund|owed)\s+(?:\u0001|\d+(?:[.,]\d+)?\b)/i.test(sentence) ||
    (/(?:\u0001|\d+[.,]\d\d\b)/.test(sentence) && /refund it in medusa admin|refund only|pay the customer/i.test(sentence))
}

function inspect(file: string, source: string) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const violations: string[] = [], checked = new Set<ts.Node>()
  function visit(node: ts.Node, owner = '') {
    if (ts.isFunctionDeclaration(node)) owner = node.name?.text ?? ''
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      let group: ts.Node = node
      while (isSum(group.parent) || ts.isParenthesizedExpression(group.parent)) group = group.parent
      if (!checked.has(group)) {
        for (const sentence of literalText(group).split(/\.(?:\s|$)/)) {
          if (file === implementation && owner === 'repaymentRefusal' &&
            sentence === `If it is all ${amountMarker} of this refund, refund it in Medusa Admin and use tally-ledger-resolve apply <medusaRefundId>; if it is less, it needs a manual correction, see the operator docs`) continue
          if (namesAmountToPay(sentence)) violations.push(`${file}: ${group.getText()}`)
        }
      }
      checked.add(group)
    }
    ts.forEachChild(node, child => visit(child, owner))
  }
  visit(tree)
  return violations
}

export function expectNoAmountToPay(message: string) {
  expect(message).not.toMatch(/\d+[.,]\d\d/)
  expect(message).not.toMatch(/refund it in Medusa Admin|refund only|still to pay/i)
}

// The HTTP specs also use the message assertion above.
if (expect.getState().testPath === __filename) {
  it('finds no sentence naming an amount to pay except the one in repaymentRefusal', () => {
    const files = ts.sys.readDirectory(src, ['.ts', '.tsx'], ['**/__tests__/**'])
    expect(files).toContain(implementation)
    for (const file of files) expect(inspect(file, readFileSync(file, 'utf8'))).toEqual([])
  })

  it.each([
    ["'Still ' + 'to pay: ' + remaining", 1],
    ['`For ${part.totalMinor}, ` + `refund it in Medusa Admin.`', 1],
    ['`For payment ${payment.id}, refund it in Medusa Admin.`', 0],
    ['`Total ${part.totalMinor}. Refund only on payment ${payment.id}.`', 0],
    ['`Pay ${remaining} to the customer.`', 1],
    ['`Hand ${remaining} over in cash.`', 1],
    ['`Give back ${remaining}.`', 1],
    ['`Refund ${remaining} in Medusa Admin.`', 1],
    ['`They are owed ${remaining}.`', 1],
  ] as const)('checks the amount and instruction in %s', (expression, count) => {
    expect(inspect(implementation, `function elsewhere() { return ${expression} }`)).toHaveLength(count)
  })
}
