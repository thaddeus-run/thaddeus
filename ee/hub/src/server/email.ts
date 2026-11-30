import { Resend } from 'resend';

import type { HubEnv } from '../env';

export interface Email {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}

// Where test stages keep sent mail, so a test can read the magic link. It is
// a tenant object under a name no organization handle can take.
export const MAILBOX = '~mailbox';

/**
 * Sends one email. With HUB_RESEND_API_KEY it goes out through Resend from
 * HUB_EMAIL_FROM. Without it the message is only logged, and a test stage
 * also keeps it for GET /__test/email.
 */
export async function sendEmail(env: HubEnv, email: Email): Promise<void> {
  if (env.HUB_RESEND_API_KEY !== undefined && env.HUB_RESEND_API_KEY !== '') {
    const resend = new Resend(env.HUB_RESEND_API_KEY);
    const { error } = await resend.emails.send({
      from: env.HUB_EMAIL_FROM ?? 'ThadHub <hub@thaddeus.run>',
      to: email.to,
      subject: email.subject,
      text: email.text,
    });
    if (error !== null)
      throw new Error(`Resend refused the email: ${error.message}`);
    return;
  }
  console.log(`email to ${email.to}: ${email.subject}\n${email.text}`);
  if (env.HUB_TEST_HOOKS === '1') {
    await env.TENANT.getByName(MAILBOX).testBackend({
      op: 'put',
      key: `mail/${email.to.toLowerCase()}`,
      value: btoa(JSON.stringify(email)),
    });
  }
}
