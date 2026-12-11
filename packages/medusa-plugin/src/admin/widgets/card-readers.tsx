import { defineWidgetConfig } from '@medusajs/admin-sdk'
import { Button, Checkbox, Container, Heading, Label, Select, Switch, Text, toast } from '@medusajs/ui'
import { useEffect, useState } from 'react'
import { bodyFromForm, formFromSettings, formProblem, savedMessage, type Settings } from '../lib/reader-form'
import { sdk } from '../lib/sdk'

const endpoint = '/admin/tally/terminal'
type Reader = { id: string; label: string; status: 'online' | 'offline' }
type TerminalResponse = { configured: false; problem: string } | {
  configured: true
  source: 'store' | 'options'
  settings: Settings | null
  readers: Reader[] | null
  readersProblem?: string
  problem?: string
}

// v2's Default terminal / Enabled terminals / Lock terminal selection, backed by /admin/tally/terminal.
function CardReaders() {
  const [data, setData] = useState<TerminalResponse | null>(null)
  const [form, setForm] = useState(() => formFromSettings(null))
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  function applyResponse(response: TerminalResponse) {
    setData(response)
    setForm(formFromSettings(response.configured ? response.settings : null))
    setError('')
  }

  useEffect(() => {
    sdk.client.fetch<TerminalResponse>(endpoint).then(applyResponse).catch((failure: Error) => {
      setError(`Could not load the card reader settings: ${failure.message}`)
    })
  }, [])

  async function submit(method: 'PUT' | 'DELETE') {
    setSaving(true)
    try {
      applyResponse(await sdk.client.fetch<TerminalResponse>(endpoint, {
        method, ...(method === 'PUT' && { body: bodyFromForm(form) }),
      }))
      toast.success(savedMessage(method))
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setSaving(false)
    }
  }

  if (!data?.configured) return <Container>
    <Heading level="h2">Card readers</Heading>
    {data && <Text>Card readers are off: {data.problem}</Text>}
    {error && <Text className="text-ui-fg-error">{error}</Text>}
  </Container>

  const saved = formFromSettings(data.settings)
  const unchanged = saved.defaultReaderId === form.defaultReaderId && saved.lock === form.lock &&
    saved.allowed.length === form.allowed.length && saved.allowed.every(id => form.allowed.includes(id))
  const problem = formProblem(form)
  const readOnly = saving || data.readers === null
  const readers: { id: string; label: string; status?: Reader['status'] }[] = [...(data.readers ?? [])]
  for (const id of [...saved.allowed, saved.defaultReaderId]) {
    if (id && !readers.some(reader => reader.id === id)) readers.push({ id, label: id })
  }

  return <Container className="flex flex-col gap-y-4">
    <Heading level="h2">Card readers</Heading>
    <Text>{data.source === 'store' ? "Set here, in the store's settings." : 'From the plugin options in medusa-config. Saving here replaces them.'}</Text>
    {data.problem && <Text className="text-ui-fg-error">{data.problem}</Text>}
    {data.readersProblem && <Text>{data.readersProblem}</Text>}
    <fieldset className="flex flex-col gap-y-2">
      <legend>Allowed readers</legend>
      {readers.map(({ id, label, status }) => <Label key={id} className="flex items-center gap-x-2">
        <Checkbox checked={form.allowed.includes(id)} disabled={readOnly} onCheckedChange={checked => {
          setForm({ ...form, allowed: checked ? [...form.allowed, id] : form.allowed.filter(readerId => readerId !== id) })
        }} />
        {label}{status && ` · ${status === 'online' ? 'Online' : 'Offline'}`}
      </Label>)}
      <Text size="small">None ticked: tills may use every reader at the location.</Text>
    </fieldset>
    <div>
      <Label htmlFor="tally-default-reader">Default reader</Label>
      <Select disabled={readOnly} value={`id:${form.defaultReaderId}`} onValueChange={value => setForm({ ...form, defaultReaderId: value.slice(3) })}>
        <Select.Trigger id="tally-default-reader"><Select.Value>{readers.find(reader => reader.id === form.defaultReaderId)?.label ?? 'None'}</Select.Value></Select.Trigger>
        <Select.Content>
          <Select.Item value="id:">None</Select.Item>
          {readers.filter(reader => !form.allowed.length || form.allowed.includes(reader.id)).map(reader =>
            <Select.Item key={reader.id} value={`id:${reader.id}`}>{reader.label}</Select.Item>)}
        </Select.Content>
      </Select>
      <Text size="small">The reader a till pays with until it picks another.</Text>
    </div>
    <div>
      <Label className="flex items-center gap-x-2">
        <Switch checked={form.lock} disabled={readOnly} onCheckedChange={lock => setForm({ ...form, lock })} />
        Lock to the default reader
      </Label>
      <Text size="small">Cashiers cannot change the reader at checkout. Needs a default reader.</Text>
    </div>
    {problem && <Text className="text-ui-fg-error">{problem}</Text>}
    {error && <Text className="text-ui-fg-error">{error}</Text>}
    <div className="flex gap-x-2">
      <Button disabled={readOnly || !!problem || unchanged} onClick={() => submit('PUT')}>Save</Button>
      {data.source === 'store' && <Button variant="secondary" disabled={saving} onClick={() => submit('DELETE')}>Use the plugin options</Button>}
    </div>
  </Container>
}

export const config = defineWidgetConfig({ zone: 'store.details.after' })
export default CardReaders
