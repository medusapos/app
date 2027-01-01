import { useEffect, useRef, useState, type JSX } from 'react';
import { Platform, View } from 'react-native';
import { Button, Dialog, DialogContent, DialogFooter, DialogTitle, IconButton, Input, Label, Loader, Text, XIcon } from '@tallyui/components';
import { CustomerServiceError } from '@tallyui/core';
import { uuidv7 } from '@tallyui/pos';
import { EMAIL_SHAPE } from '../lib/email-shape';
import { RECEIPT_EMAIL_FAILED } from '../lib/receipt-email';
import { enqueueReceiptEmail, paidEmailNotice, receiptEmailQueued, retryableReceiptEmailError, useReceiptEmailQueue, useReceiptEmailSent } from '../lib/receipt-email-queue';
import { defaultStorage } from '../lib/session';
import { useSession } from '../lib/session-context';

/** Full-width “Receipt sent to …” confirmation for the paid footer's `notice` row. */
export function EmailReceiptSent({ email }: { email: string }) {
  return <Text testID="receipt-email-sent" accessibilityRole="alert" className="w-full">{`Receipt sent to ${email}.`}</Text>;
}

export function EmailReceiptQueued({ email }: { email: string }) {
  return <Text testID="receipt-email-queued" accessibilityRole="alert" className="w-full">{`Receipt to ${email} is queued and sent when the till is online.`}</Text>;
}

const GAVE_UP = / \(gave up after \d+ tries\)$/;

/** A queued email that stopped trying. Our own general sentence is no reason, so it is left out; a store's refusal
 * (no "gave up") stands alone, as another try doesn't mend it. */
export function EmailReceiptFailed({ email, reason }: { email: string; reason: string }) {
  const general = reason.replace(GAVE_UP, '') === RECEIPT_EMAIL_FAILED;
  const again = general || GAVE_UP.test(reason) ? '. Send it again in Settings › Health.' : '';
  return <Text testID="receipt-email-failed" accessibilityRole="alert" className="w-full text-destructive">{`Couldn't send the receipt to ${email}${general ? '' : `: ${reason}`}${again}`}</Text>;
}

/** Opens the paid screen's Email Receipt dialog. A successful send reports the address through `onSentChange`;
 * the caller shows it with `EmailReceiptSent`. */
export function EmailReceipt({ orderId, online, defaultEmail, send, queue, onUnauthorized, onSentChange }: {
  orderId: string | undefined;
  online: boolean;
  defaultEmail?: string;
  onSentChange: (sent: { email: string; queued: boolean } | null) => void;
  send: (orderId: string, email: string, clientEmailId: string) => Promise<void>;
  queue: (email: string, attempted: boolean, clientEmailId: string) => boolean;
  onUnauthorized: () => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(defaultEmail ?? '');
  const [emailError, setEmailError] = useState<'required' | 'invalid' | null>(null);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const willQueue = !online || orderId === undefined;
  const openButton = useRef<View>(null);
  const wasOpen = useRef(false);
  // Match WCPOS v2's receipt-actions.tsx onCloseAutoFocus.
  useEffect(() => {
    if (wasOpen.current && !open && Platform.OS === 'web') {
      (openButton.current as unknown as HTMLElement)?.focus({ preventScroll: true });
    }
    wasOpen.current = open;
  }, [open]);
  function openDialog() {
    setText(defaultEmail ?? '');
    setEmailError(null);
    setMessage(null);
    onSentChange(null);
    setOpen(true);
  }
  // While a send is in flight the dialog stays open, so its result always lands.
  function close() {
    if (!sending) setOpen(false);
  }
  async function submit() {
    const email = text.trim();
    if (sending) return;
    setMessage(null);
    if (!email) {
      setEmailError('required');
      return;
    }
    if (!EMAIL_SHAPE.test(email)) {
      setEmailError('invalid');
      return;
    }
    const clientEmailId = uuidv7(); // One id for this press, whether it is sent now, from the queue, or both.
    if (willQueue) {
      if (!queue(email, false, clientEmailId)) {
        setMessage(RECEIPT_EMAIL_FAILED);
        return;
      }
      onSentChange({ email, queued: true });
      setOpen(false);
      return;
    }
    setSending(true);
    try {
      await send(orderId, email, clientEmailId);
      onSentChange({ email, queued: false });
      setOpen(false);
    } catch (error) {
      const kind = retryableReceiptEmailError(error);
      if (kind === 'retry') {
        if (!queue(email, true, clientEmailId)) {
          setMessage(RECEIPT_EMAIL_FAILED);
          return;
        }
        onSentChange({ email, queued: true });
        setOpen(false);
        return;
      }
      if (kind === 'unauthorized') onUnauthorized();
      setMessage(error instanceof CustomerServiceError ? error.message : RECEIPT_EMAIL_FAILED);
    } finally {
      setSending(false);
    }
  }
  return <View dataSet={{ print: 'hide' }} className="max-w-full shrink items-start gap-2">
    <Button ref={openButton} variant="outline" className="h-11" testID="receipt-email-open" onPress={openDialog}>
      <Text>Email receipt</Text>
    </Button>
    <Dialog open={open} onOpenChange={(next) => { if (!next) close(); }}>
      <DialogContent testID="receipt-email-dialog" className="max-w-96 gap-4 p-4">
        <View className="flex-row items-center justify-between">
          <DialogTitle>Email Receipt</DialogTitle>
          <IconButton testID="receipt-email-x" accessibilityLabel="Close" className="h-11 w-11" disabled={sending} onPress={close}>
            <View className="text-foreground"><XIcon size={24} /></View>
          </IconButton>
        </View>
        <View className="gap-2">
          <Label nativeID="receipt-email-label">Email Address</Label>
          <Input className={emailError ? 'border-destructive' : undefined}><Input.Field testID="receipt-email-field" value={text} autoFocus
            onChangeText={value => {
              setText(value);
              if (emailError === 'invalid' || value.trim()) setEmailError(null);
            }}
            accessibilityLabel="Email Address" accessibilityLabelledBy="receipt-email-label" keyboardType="email-address"
            autoCapitalize="none" autoComplete="email" onSubmitEditing={() => { void submit(); }} /></Input>
          {emailError === 'required' ? <Text testID="receipt-email-required" className="text-destructive" accessibilityRole="alert">Enter an email address</Text> : null}
          {emailError === 'invalid' ? <Text testID="receipt-email-invalid" className="text-destructive" accessibilityRole="alert">Invalid email address</Text> : null}
          {!online ? <Text className="text-xs text-muted-foreground">This device can’t reach your store right now. The receipt will be emailed automatically when the connection returns.</Text>
            : orderId === undefined ? <Text className="text-xs text-muted-foreground">The receipt is emailed once this sale reaches the store.</Text> : null}
          {message !== null ? <Text className="text-destructive" accessibilityRole="alert">{message}</Text> : null}
        </View>
        <DialogFooter className="flex-row justify-end gap-2">
          <Button variant="outline" testID="receipt-email-cancel" disabled={sending} onPress={close}><Text>Cancel</Text></Button>
          <Button testID="receipt-email-send" disabled={sending}
            onPress={() => { void submit(); }}>
            {sending ? <Loader size="sm" testID="receipt-email-sending" /> : null}
            <Text>{willQueue ? 'Send when online' : 'Send'}</Text>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </View>;
}

export type SheetReceiptEmail = { online: boolean; send: (orderId: string, email: string, clientEmailId?: string) => Promise<void>; drain: () => void; onUnauthorized: () => void };

/** The Email Receipt button and its sent / queued / failed line for an order sheet's receipt. */
export function useSheetReceiptEmail({ receiptEmail, saleId, orderId, queueOrderId, defaultEmail, initialView }: {
  receiptEmail: SheetReceiptEmail | undefined;
  /** The till's id of the sale (clientOrderId on a store order), which keys the queue. Without one nothing is offered. */
  saleId: string | undefined;
  orderId: string | undefined;
  /** Kept on a queued row when this till's outbox can't name the store order. */
  queueOrderId?: string;
  defaultEmail?: string;
  initialView?: string;
}): { emailReceipt?: JSX.Element; notice?: JSX.Element } {
  const { session } = useSession();
  const [sent, setSent] = useState<{ saleId: string; email: string; at: number } | null>(null);
  const baseUrl = session?.baseUrl ?? '';
  const emailQueue = useReceiptEmailQueue(defaultStorage(), baseUrl);
  useReceiptEmailSent(baseUrl, row => {
    if (receiptEmail && row.saleId === saleId) setSent({ saleId: row.saleId, email: row.email, at: Date.now() });
  });
  useEffect(() => { setSent(null); }, [saleId, initialView]);
  if (!receiptEmail || !saleId) return {};
  const outcome = paidEmailNotice(emailQueue, saleId, sent);
  const notice = outcome?.kind === 'failed' ? <EmailReceiptFailed email={outcome.email} reason={outcome.reason!} />
    : outcome?.kind === 'queued' ? <EmailReceiptQueued email={outcome.email} />
    : outcome?.kind === 'sent' ? <EmailReceiptSent email={outcome.email} /> : undefined;
  const emailReceipt = session ? <EmailReceipt key={saleId} orderId={orderId} defaultEmail={defaultEmail}
    online={receiptEmail.online} send={receiptEmail.send} onUnauthorized={receiptEmail.onUnauthorized}
    queue={(email, attempted, clientEmailId) => {
      const storage = defaultStorage();
      enqueueReceiptEmail(storage, session.baseUrl, saleId, email, Date.now(), attempted, queueOrderId, clientEmailId);
      const queued = receiptEmailQueued(storage, session.baseUrl, saleId, email);
      if (queued) receiptEmail.drain();
      return queued;
    }} onSentChange={result => {
      if (result === null) setSent(null);
      else if (!result.queued) setSent({ saleId, email: result.email, at: Date.now() });
    }} /> : undefined;
  return { emailReceipt, notice };
}
