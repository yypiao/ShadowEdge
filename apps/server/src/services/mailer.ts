import nodemailer, { type Transporter } from 'nodemailer';
import { config } from '../config.js';

export interface Mailer {
  send(to: string, subject: string, text: string): Promise<void>;
}

export function createMailer(): Mailer {
  let transporter: Transporter | undefined;
  return {
    async send(to, subject, text) {
      if (!config.smtpUrl) throw new Error('SMTP_URL 未配置');
      transporter ??= nodemailer.createTransport(config.smtpUrl);
      await transporter.sendMail({ from: config.mailFrom, to, subject, text });
    },
  };
}
