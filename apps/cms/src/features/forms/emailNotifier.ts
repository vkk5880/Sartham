/** Turns a stored submission into durable email jobs. It sends nothing itself. */
import { renderFormNotificationEmail } from '@/features/paywalls/templates';
import { enqueueEmailJob, type OutboxPayload } from '@/features/paywalls/emailOutbox';
import type { EmailMessage } from '@sartham/sdk/features/paywalls';
import { EmailMessageSchema } from '@sartham/sdk/features/paywalls';

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface FormNotificationContext {
  form: Rec;
  submissionId: string;
  values: ReadonlyArray<{ name: string; label: string; value: string }>;
  siteName: string;
}

/** Builds the messages for one submission. Plugins may replace the default builder. */
export type FormEmailSender = (context: FormNotificationContext) => EmailMessage[] | Promise<EmailMessage[]>;

const CONTROL = /[\r\n\u0000-\u001f\u007f]/g;
const EMAIL_IN = /<?([^<>\s,;"]+@[^<>\s,;"]+)>?\s*$/;

function address(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const match = EMAIL_IN.exec(raw.trim());
  return match ? match[1] : undefined;
}

/** Replaces `{{field}}` with the clean submitted value. Header-bound output has no line breaks. */
function fillTemplate(template: string, values: FormNotificationContext['values']): string {
  return template.replace(/\{\{\s*([a-zA-Z][\w-]*)\s*\}\}/g, (_, name: string) => {
    const hit = values.find((v) => v.name === name);
    return hit ? hit.value.replace(CONTROL, ' ').slice(0, 200) : '';
  });
}

const defaultSender: FormEmailSender = ({ form, values, siteName }) => {
  const emails = Array.isArray(form.emails) ? form.emails : [];
  const title = typeof form.title === 'string' ? form.title : 'Form';
  const out: EmailMessage[] = [];
  for (const entry of emails) {
    if (!isRec(entry)) continue;
    const to = address(fillTemplate(String(entry.emailTo ?? ''), values));
    if (!to) continue;
    const rendered = renderFormNotificationEmail({
      siteName,
      formTitle: title,
      fields: values.map((v) => ({ label: v.label, value: v.value })),
    });
    const subjectTemplate = typeof entry.subject === 'string' && entry.subject.trim() ? entry.subject : rendered.subject;
    const replyTo = address(fillTemplate(String(entry.replyTo ?? ''), values));
    const from = address(fillTemplate(String(entry.emailFrom ?? ''), values));
    const candidate = {
      to,
      subject: fillTemplate(subjectTemplate, values).replace(CONTROL, ' ').trim() || rendered.subject,
      html: rendered.html,
      text: rendered.text,
      ...(replyTo ? { replyTo } : {}),
      ...(from ? { from } : {}),
    };
    const parsed = EmailMessageSchema.safeParse(candidate);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
};

let sender: FormEmailSender = defaultSender;

export function registerFormEmailSender(next: FormEmailSender): void {
  sender = next;
}
export function resetFormEmailSender(): void {
  sender = defaultSender;
}

export interface DispatchFormNotificationsInput extends FormNotificationContext {
  payload: OutboxPayload;
  req?: unknown;
}

/** Enqueues one job per message inside the caller's transaction. A failure here fails the whole submission. */
export async function dispatchFormNotifications(input: DispatchFormNotificationsInput): Promise<number> {
  const messages = await sender(input);
  let index = 0;
  for (const message of messages) {
    await enqueueEmailJob({
      payload: input.payload,
      req: input.req,
      idempotencyKey: `form:${input.submissionId}:${index}`,
      message,
    });
    index += 1;
  }
  return messages.length;
}
