import fs from 'fs';
import path from 'path';
import { Resend } from 'resend';

export type EmailReminderOffset = 'week_before' | 'day_before' | 'morning_of';

export interface EmailConfigStatus {
  provider: 'resend';
  configured: boolean;
  targetEmail: string;
  fromEmail: string;
}

export interface EmailReminderOptions {
  sendImmediate?: boolean;
  reminders?: EmailReminderOffset[];
  workdayStartTime?: string; // HH:mm (horário local de Recife)
}

export interface AppointmentEmailPayload {
  code?: string;
  entryType?: 'client' | 'commitment';
  commitmentCategory?: string;
  location?: string;
  date?: string;
  startTime?: string;
  endTime?: string;
  durationMinutes?: number;
  clientName?: string;
  clientCpf?: string;
  clientPhone?: string;
  clientAddress?: string;
  clientEmail?: string;
  descriptionMode?: 'complete' | 'brief';
  caseDescription?: string;
  briefSubject?: string;
  notes?: string;
  documents?: Array<{ name?: string; url?: string }>;
  emailReminderConfig?: {
    sendImmediate?: boolean;
    reminders?: EmailReminderOffset[];
  };
}

export interface ScheduledEmailSummary {
  id: string;
  offset: EmailReminderOffset;
  label: string;
  scheduledAt: string;
}

export interface SkippedReminderSummary {
  offset: EmailReminderOffset;
  label: string;
  reason: 'past' | 'beyond_30_days' | 'error';
  detail?: string;
}

export interface SendAppointmentEmailResult {
  statusCode: number;
  body: Record<string, unknown>;
}

const MAX_SINGLE_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024; // 25 MB
const RECIFE_UTC_OFFSET_HOURS = 3; // America/Recife = UTC-03:00 (sem horário de verão)
const MIN_FUTURE_SCHEDULE_MS = 2 * 60 * 1000; // 2 minutos no futuro
const MAX_RESEND_SCHEDULE_MS = 29.5 * 24 * 60 * 60 * 1000; // Margem segura abaixo do limite de 30 dias do Resend
const VALID_OFFSETS: ReadonlySet<EmailReminderOffset> = new Set([
  'week_before',
  'day_before',
  'morning_of',
]);
const SAFE_RESEND_ID_PATTERN = /^[a-zA-Z0-9_-]{8,100}$/;

function escapeHtml(val: unknown): string {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function parseDateParts(
  dateStr: string
): { year: number; month: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}

function parseTimeParts(
  timeStr: string,
  fallbackHour = 8,
  fallbackMinute = 0
): { hour: number; minute: number } {
  const m = /^(\d{2}):(\d{2})$/.exec((timeStr || '').trim());
  if (!m) return { hour: fallbackHour, minute: fallbackMinute };
  const hour = Math.min(Math.max(Number(m[1]), 0), 23);
  const minute = Math.min(Math.max(Number(m[2]), 0), 59);
  return { hour, minute };
}

function buildRecifeDateUTC(
  dateStr: string,
  timeStr: string,
  daysOffset: number
): Date | null {
  const parts = parseDateParts(dateStr);
  if (!parts) return null;
  const { hour, minute } = parseTimeParts(timeStr, 8, 0);
  return new Date(
    Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day + daysOffset,
      hour + RECIFE_UTC_OFFSET_HOURS,
      minute,
      0,
      0
    )
  );
}

function formatDateBR(dateStr: string): string {
  const parts = parseDateParts(dateStr);
  if (!parts) return dateStr;
  return `${String(parts.day).padStart(2, '0')}/${String(parts.month).padStart(
    2,
    '0'
  )}/${parts.year}`;
}

function getReminderMeta(
  offset: EmailReminderOffset,
  workdayStartTime: string
): { label: string; subjectPrefix: string; bannerTag: string; introLine: string } {
  switch (offset) {
    case 'week_before':
      return {
        label: '1 semana antes',
        subjectPrefix: 'Lembrete (Falta 1 semana)',
        bannerTag: 'Lembrete · Falta 1 semana',
        introLine:
          'Este é um lembrete automático: faltam 7 dias para o compromisso abaixo.',
      };
    case 'day_before':
      return {
        label: '1 dia antes',
        subjectPrefix: 'Lembrete (É amanhã)',
        bannerTag: 'Lembrete · Amanhã',
        introLine:
          'Este é um lembrete automático: o compromisso abaixo acontece amanhã.',
      };
    case 'morning_of':
      return {
        label: `Manhã do dia (${workdayStartTime})`,
        subjectPrefix: 'Lembrete (Hoje)',
        bannerTag: 'Lembrete · Hoje',
        introLine:
          'Bom dia! Este é o lembrete de início de expediente para o compromisso de hoje.',
      };
  }
}

function buildEmailBodies(
  appointment: AppointmentEmailPayload,
  reminderHeader?: {
    subjectPrefix: string;
    bannerTag: string;
    introLine: string;
  }
): { subject: string; textBody: string; htmlBody: string } {
  const isCommitment = appointment.entryType === 'commitment';
  const docsArray = Array.isArray(appointment.documents)
    ? appointment.documents.slice(0, 10)
    : [];
  const dateFormatted = formatDateBR(appointment.date || '');

  const baseTitle = isCommitment
    ? `${appointment.clientName} (${dateFormatted} às ${appointment.startTime || '-'})`
    : `${appointment.clientName} (${dateFormatted} às ${appointment.startTime || '-'})`;

  const subject = reminderHeader
    ? `${reminderHeader.subjectPrefix} [${appointment.code || 'FL'}] — ${baseTitle} | Fernandes & Lins Assessoria Jurídica`
    : isCommitment
    ? `Compromisso na Agenda [${appointment.code || 'FL'}] — ${appointment.clientName} | Fernandes & Lins Assessoria Jurídica`
    : `Novo Agendamento [${appointment.code || 'FL'}] — ${appointment.clientName} | Fernandes & Lins Assessoria Jurídica`;

  if (isCommitment) {
    const commitmentObs =
      appointment.briefSubject ||
      appointment.caseDescription ||
      appointment.notes ||
      'Sem observações adicionais.';
    const commitmentCat = appointment.commitmentCategory || 'Compromisso';
    const commitmentLoc =
      appointment.location ||
      'R. Boanerges Pereira, 08 - Sl 06 - Jordão, Recife - PE, 51260-000';

    const textBody = [
      reminderHeader
        ? `FERNANDES & LINS ASSESSORIA JURÍDICA — ${reminderHeader.bannerTag.toUpperCase()}`
        : 'FERNANDES & LINS ASSESSORIA JURÍDICA — COMPROMISSO REGISTRADO NA AGENDA',
      ...(reminderHeader ? ['', reminderHeader.introLine] : []),
      '',
      `Código: ${appointment.code || '-'}`,
      `Compromisso: ${appointment.clientName}`,
      `Categoria: ${commitmentCat}`,
      `Data: ${dateFormatted}`,
      `Horário: ${appointment.startTime || '-'} às ${appointment.endTime || '-'} (${appointment.durationMinutes || 45} min)`,
      `Local: ${commitmentLoc}`,
      '',
      'OBSERVAÇÕES:',
      commitmentObs,
    ].join('\n');

    const bannerSubtitle = reminderHeader
      ? `Fernandes & Lins Assessoria Jurídica · ${reminderHeader.bannerTag}`
      : 'Fernandes & Lins Assessoria Jurídica · Compromisso';

    const htmlBody = `
      <div style="font-family: Arial, sans-serif; color: #0F172A; max-width: 640px; margin: 0 auto; border: 1px solid #CBD5E1; border-radius: 12px; overflow: hidden;">
        <div style="background: #0B2545; color: #FFFFFF; padding: 20px 24px;">
          <p style="margin: 0; font-size: 11px; text-transform: uppercase; letter-spacing: 1px; color: #FACC15; font-weight: bold;">${escapeHtml(bannerSubtitle)}</p>
          <h2 style="margin: 6px 0 0; font-size: 20px;">${escapeHtml(appointment.clientName)}</h2>
        </div>
        <div style="padding: 20px 24px; background: #FFFFFF; font-size: 14px; line-height: 1.55;">
          ${
            reminderHeader
              ? `<p style="margin: 0 0 14px; padding: 10px 12px; background: #FEF9C3; border: 1px solid #FDE047; border-radius: 8px; color: #0B2545; font-weight: 600;">${escapeHtml(reminderHeader.introLine)}</p>`
              : ''
          }
          <p style="margin: 0 0 8px;"><strong>Código:</strong> ${escapeHtml(appointment.code)}</p>
          <p style="margin: 0 0 8px;"><strong>Categoria:</strong> ${escapeHtml(commitmentCat)}</p>
          <p style="margin: 0 0 8px;"><strong>Data e Horário:</strong> ${escapeHtml(dateFormatted)} · ${escapeHtml(appointment.startTime)} às ${escapeHtml(appointment.endTime)} (${escapeHtml(appointment.durationMinutes || 45)} min)</p>
          <p style="margin: 0 0 12px;"><strong>Local:</strong> ${escapeHtml(commitmentLoc)}</p>
          <hr style="border: none; border-top: 1px solid #E2E8F0; margin: 16px 0;" />
          <p style="margin: 0 0 6px;"><strong>Observações:</strong></p>
          <div style="background: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 8px; padding: 12px; white-space: pre-line;">${escapeHtml(commitmentObs)}</div>
        </div>
      </div>
    `;

    return { subject, textBody, htmlBody };
  }

  const caseModeLabel =
    appointment.descriptionMode === 'complete'
      ? 'Descrição Completa + PDFs'
      : 'Descrição Breve / Assunto';
  const caseContent =
    appointment.descriptionMode === 'complete'
      ? appointment.caseDescription || 'Não informado'
      : appointment.briefSubject || 'Não informado';
  const docsText =
    docsArray.length > 0
      ? docsArray.map((d) => `- ${d?.name || 'documento.pdf'}`).join('\n')
      : 'Nenhum documento PDF anexado';

  const textBody = [
    reminderHeader
      ? `FERNANDES & LINS ASSESSORIA JURÍDICA — ${reminderHeader.bannerTag.toUpperCase()}`
      : 'FERNANDES & LINS ASSESSORIA JURÍDICA — NOVO ATENDIMENTO REGISTRADO',
    ...(reminderHeader ? ['', reminderHeader.introLine] : []),
    '',
    `Protocolo: ${appointment.code || '-'}`,
    `Data: ${dateFormatted}`,
    `Horário: ${appointment.startTime || '-'} às ${appointment.endTime || '-'} (${appointment.durationMinutes || 45} min)`,
    '',
    'DADOS DO CLIENTE:',
    `Nome: ${appointment.clientName}`,
    `CPF: ${appointment.clientCpf || 'Não informado'}`,
    `Telefone/WhatsApp: ${appointment.clientPhone || 'Não informado'}`,
    `Endereço: ${appointment.clientAddress || 'Não informado'}`,
    ...(appointment.clientEmail
      ? [`E-mail do Cliente: ${appointment.clientEmail}`]
      : []),
    '',
    `REGISTRO (${caseModeLabel}):`,
    caseContent,
    '',
    'DOCUMENTAÇÃO EM PDF:',
    docsText,
  ].join('\n');

  const bannerSubtitle = reminderHeader
    ? `Fernandes & Lins Assessoria Jurídica · ${reminderHeader.bannerTag}`
    : 'Fernandes & Lins Assessoria Jurídica';

  const htmlBody = `
    <div style="font-family: Arial, sans-serif; color: #0F172A; max-width: 640px; margin: 0 auto; border: 1px solid #CBD5E1; border-radius: 12px; overflow: hidden;">
      <div style="background: #0B2545; color: #FFFFFF; padding: 20px 24px;">
        <p style="margin: 0; font-size: 11px; text-transform: uppercase; letter-spacing: 1px; color: #FACC15; font-weight: bold;">${escapeHtml(bannerSubtitle)}</p>
        <h2 style="margin: 6px 0 0; font-size: 20px;">${reminderHeader ? 'Atendimento:' : 'Novo Agendamento:'} ${escapeHtml(appointment.clientName)}</h2>
      </div>
      <div style="padding: 20px 24px; background: #FFFFFF; font-size: 14px; line-height: 1.55;">
        ${
          reminderHeader
            ? `<p style="margin: 0 0 14px; padding: 10px 12px; background: #FEF9C3; border: 1px solid #FDE047; border-radius: 8px; color: #0B2545; font-weight: 600;">${escapeHtml(reminderHeader.introLine)}</p>`
            : ''
        }
        <p style="margin: 0 0 12px;"><strong>Protocolo:</strong> ${escapeHtml(appointment.code)}</p>
        <p style="margin: 0 0 12px;"><strong>Data e Horário:</strong> ${escapeHtml(dateFormatted)} · ${escapeHtml(appointment.startTime)} às ${escapeHtml(appointment.endTime)}</p>
        <hr style="border: none; border-top: 1px solid #E2E8F0; margin: 16px 0;" />
        <p style="margin: 0 0 6px;"><strong>CPF:</strong> ${escapeHtml(appointment.clientCpf || 'Não informado')}</p>
        <p style="margin: 0 0 6px;"><strong>Telefone / WhatsApp:</strong> ${escapeHtml(appointment.clientPhone || 'Não informado')}</p>
        <p style="margin: 0 0 6px;"><strong>Endereço:</strong> ${escapeHtml(appointment.clientAddress || 'Não informado')}</p>
        ${appointment.clientEmail ? `<p style="margin: 0 0 6px;"><strong>E-mail do Cliente:</strong> ${escapeHtml(appointment.clientEmail)}</p>` : ''}
        <hr style="border: none; border-top: 1px solid #E2E8F0; margin: 16px 0;" />
        <p style="margin: 0 0 6px;"><strong>${escapeHtml(caseModeLabel)}:</strong></p>
        <div style="background: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 8px; padding: 12px; white-space: pre-line;">${escapeHtml(caseContent)}</div>
        <p style="margin: 14px 0 4px;"><strong>Documentação em PDF (${docsArray.length}):</strong></p>
        <pre style="margin: 0; font-family: Arial, sans-serif; color: #334155;">${escapeHtml(docsText)}</pre>
      </div>
    </div>
  `;

  return { subject, textBody, htmlBody };
}

export function getEmailConfigStatus(): EmailConfigStatus {
  const resendApiKey = (process.env.RESEND_API_KEY || '').trim();
  const targetEmail = (
    process.env.NOTIFICATION_EMAIL || 'marciel.fernandes@hotmail.com'
  ).trim();
  const rawFrom = (
    process.env.RESEND_FROM ||
    process.env.SMTP_FROM ||
    'Fernandes & Lins Assessoria Jurídica <onboarding@resend.dev>'
  ).trim();
  const fromEmail = rawFrom.replace(
    /Fernandes\s*&\s*Lins\s+Advocacia/gi,
    'Fernandes & Lins Assessoria Jurídica'
  );

  return {
    provider: 'resend',
    configured: Boolean(resendApiKey),
    targetEmail,
    fromEmail,
  };
}

export async function sendAppointmentEmail(
  appointment: AppointmentEmailPayload | undefined,
  uploadsDir?: string,
  options?: EmailReminderOptions
): Promise<SendAppointmentEmailResult> {
  if (!appointment || !appointment.clientName || !appointment.date) {
    return {
      statusCode: 400,
      body: { error: 'Dados do agendamento inválidos.' },
    };
  }

  const { targetEmail, fromEmail } = getEmailConfigStatus();
  const isCommitment = appointment.entryType === 'commitment';

  const mergedConfig = {
    sendImmediate:
      options?.sendImmediate ??
      appointment.emailReminderConfig?.sendImmediate ??
      !isCommitment,
    reminders: (
      options?.reminders ??
      appointment.emailReminderConfig?.reminders ??
      (isCommitment ? ['week_before', 'day_before', 'morning_of'] : [])
    ).filter((r): r is EmailReminderOffset => VALID_OFFSETS.has(r)),
    workdayStartTime:
      typeof options?.workdayStartTime === 'string' &&
      /^\d{2}:\d{2}$/.test(options.workdayStartTime.trim())
        ? options.workdayStartTime.trim()
        : '08:00',
  };

  // Deduplica lembretes mantendo ordem cronológica
  const uniqueReminders = Array.from(new Set(mergedConfig.reminders));

  const resendApiKey = (process.env.RESEND_API_KEY || '').trim();
  if (!resendApiKey) {
    return {
      statusCode: 200,
      body: {
        sent: false,
        needsConfiguration: true,
        provider: 'resend',
        to: targetEmail,
        message: `Envio automático via Resend configurado para ${targetEmail}, mas falta definir a variável secreta RESEND_API_KEY nas Environment Variables do servidor (AI Studio ou Vercel).`,
      },
    };
  }

  const docsArray = Array.isArray(appointment.documents)
    ? appointment.documents.slice(0, 10)
    : [];
  const uploadsBaseDir = uploadsDir ? path.resolve(uploadsDir) : null;
  const attachments: Array<{ filename: string; content: Buffer }> = [];
  let totalAttachmentBytes = 0;

  if (mergedConfig.sendImmediate) {
    for (const doc of docsArray) {
      const docUrl = typeof doc?.url === 'string' ? doc.url : '';
      const rawName = String(doc?.name || 'documento.pdf')
        .replace(/[\r\n"/\\]/g, '_')
        .slice(0, 120);
      const filename = rawName.toLowerCase().endsWith('.pdf')
        ? rawName
        : `${rawName}.pdf`;

      if (docUrl.startsWith('data:application/pdf;base64,')) {
        const base64Data = docUrl.slice('data:application/pdf;base64,'.length);
        const buffer = Buffer.from(base64Data, 'base64');
        if (
          buffer.length > 0 &&
          buffer.length <= MAX_SINGLE_ATTACHMENT_BYTES &&
          totalAttachmentBytes + buffer.length <= MAX_TOTAL_ATTACHMENT_BYTES
        ) {
          totalAttachmentBytes += buffer.length;
          attachments.push({ filename, content: buffer });
        }
        continue;
      }

      if (uploadsBaseDir && docUrl.startsWith('/api/uploads/')) {
        const safeFileName = path.basename(docUrl);
        if (!safeFileName || safeFileName === '.' || safeFileName === '..')
          continue;
        const resolvedFile = path.resolve(uploadsBaseDir, safeFileName);
        if (!resolvedFile.startsWith(uploadsBaseDir + path.sep)) continue;

        if (fs.existsSync(resolvedFile)) {
          const stat = fs.statSync(resolvedFile);
          if (
            stat.isFile() &&
            stat.size <= MAX_SINGLE_ATTACHMENT_BYTES &&
            totalAttachmentBytes + stat.size <= MAX_TOTAL_ATTACHMENT_BYTES
          ) {
            totalAttachmentBytes += stat.size;
            attachments.push({
              filename,
              content: fs.readFileSync(resolvedFile),
            });
          }
        }
      }
    }
  }

  const clientReplyTo =
    typeof appointment.clientEmail === 'string' &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(appointment.clientEmail.trim())
      ? appointment.clientEmail.trim()
      : undefined;

  const resend = new Resend(resendApiKey);
  let immediateMessageId: string | undefined;
  let immediateSent = false;
  let lastErrorMessage: string | undefined;

  // 1. Envio imediato (se habilitado)
  if (mergedConfig.sendImmediate) {
    const { subject, textBody, htmlBody } = buildEmailBodies(appointment);
    try {
      const { data: resendData, error: resendError } = await resend.emails.send({
        from: fromEmail,
        to: [targetEmail],
        ...(clientReplyTo ? { replyTo: clientReplyTo } : {}),
        subject,
        text: textBody,
        html: htmlBody,
        ...(attachments.length > 0 ? { attachments } : {}),
      });
      if (resendError) {
        lastErrorMessage = `Resend recusou o envio imediato: ${resendError.message}`;
      } else {
        immediateSent = true;
        immediateMessageId = resendData?.id;
      }
    } catch (err) {
      lastErrorMessage =
        err instanceof Error
          ? `Erro ao enviar via Resend: ${err.message}`
          : 'Erro inesperado ao enviar via Resend.';
    }
  }

  // 2. Lembretes agendados via Resend (scheduledAt — sem anexos, conforme regra do Resend)
  const scheduled: ScheduledEmailSummary[] = [];
  const skipped: SkippedReminderSummary[] = [];
  const nowMs = Date.now();
  const appointmentStartUTC = buildRecifeDateUTC(
    appointment.date,
    appointment.startTime || mergedConfig.workdayStartTime,
    0
  );

  for (const offset of uniqueReminders) {
    const meta = getReminderMeta(offset, mergedConfig.workdayStartTime);
    const daysDelta =
      offset === 'week_before' ? -7 : offset === 'day_before' ? -1 : 0;

    let targetDate = buildRecifeDateUTC(
      appointment.date,
      mergedConfig.workdayStartTime,
      daysDelta
    );

    // Para o lembrete na manhã do dia: se o compromisso começar ANTES do início do expediente,
    // dispara 1 hora antes do compromisso para não chegar atrasado.
    if (
      offset === 'morning_of' &&
      targetDate &&
      appointmentStartUTC &&
      targetDate.getTime() > appointmentStartUTC.getTime()
    ) {
      targetDate = new Date(appointmentStartUTC.getTime() - 60 * 60 * 1000);
    }

    if (!targetDate) {
      skipped.push({
        offset,
        label: meta.label,
        reason: 'error',
        detail: 'Data do compromisso inválida.',
      });
      continue;
    }

    const diffMs = targetDate.getTime() - nowMs;
    if (diffMs < MIN_FUTURE_SCHEDULE_MS) {
      skipped.push({
        offset,
        label: meta.label,
        reason: 'past',
        detail: 'Data deste lembrete já passou.',
      });
      continue;
    }

    if (diffMs > MAX_RESEND_SCHEDULE_MS) {
      skipped.push({
        offset,
        label: meta.label,
        reason: 'beyond_30_days',
        detail: 'Excede o limite de 30 dias de antecedência do Resend.',
      });
      continue;
    }

    const scheduledAtIso = targetDate.toISOString();
    const { subject, textBody, htmlBody } = buildEmailBodies(appointment, meta);

    try {
      const { data: schedData, error: schedError } = await resend.emails.send({
        from: fromEmail,
        to: [targetEmail],
        ...(clientReplyTo ? { replyTo: clientReplyTo } : {}),
        subject,
        text: textBody,
        html: htmlBody,
        scheduledAt: scheduledAtIso,
      });

      if (schedError || !schedData?.id) {
        const errMsg = schedError?.message || 'Resend não retornou ID de agendamento.';
        lastErrorMessage = `Resend recusou o agendamento (${meta.label}): ${errMsg}`;
        skipped.push({
          offset,
          label: meta.label,
          reason: 'error',
          detail: errMsg,
        });
      } else {
        scheduled.push({
          id: schedData.id,
          offset,
          label: meta.label,
          scheduledAt: scheduledAtIso,
        });
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Erro inesperado.';
      lastErrorMessage = `Erro ao agendar lembrete (${meta.label}): ${errMsg}`;
      skipped.push({
        offset,
        label: meta.label,
        reason: 'error',
        detail: errMsg,
      });
    }
  }

  // Fallback para compromissos marcados para o MESMO DIA após o horário de início do expediente:
  // se o usuário pediu lembretes, não marcou envio imediato, todos os períodos já passaram e o evento ainda vai acontecer,
  // envia 1 lembrete imediato do dia para não ficar sem aviso.
  let sameDayFallbackSent = false;
  const allSkippedBecausePast =
    uniqueReminders.length > 0 &&
    scheduled.length === 0 &&
    skipped.every((s) => s.reason === 'past');

  if (
    !mergedConfig.sendImmediate &&
    allSkippedBecausePast &&
    appointmentStartUTC &&
    appointmentStartUTC.getTime() > nowMs
  ) {
    const { subject, textBody, htmlBody } = buildEmailBodies(appointment, {
      subjectPrefix: 'Lembrete (Hoje)',
      bannerTag: 'Lembrete · Compromisso Hoje',
      introLine:
        'Como o horário de início do expediente de hoje já passou, enviamos este lembrete imediatamente.',
    });
    try {
      const { data: fallbackData, error: fallbackError } =
        await resend.emails.send({
          from: fromEmail,
          to: [targetEmail],
          ...(clientReplyTo ? { replyTo: clientReplyTo } : {}),
          subject,
          text: textBody,
          html: htmlBody,
        });
      if (!fallbackError && fallbackData?.id) {
        immediateSent = true;
        sameDayFallbackSent = true;
        immediateMessageId = fallbackData.id;
      } else if (fallbackError) {
        lastErrorMessage = `Resend recusou o lembrete do dia: ${fallbackError.message}`;
      }
    } catch (err) {
      lastErrorMessage =
        err instanceof Error
          ? `Erro ao enviar lembrete do dia: ${err.message}`
          : 'Erro inesperado ao enviar lembrete do dia.';
    }
  }

  const anySuccess = immediateSent || scheduled.length > 0;
  const allBeyond30Days =
    !immediateSent &&
    scheduled.length === 0 &&
    skipped.length > 0 &&
    skipped.every((s) => s.reason === 'beyond_30_days' || s.reason === 'past');

  if (!anySuccess && !allBeyond30Days) {
    return {
      statusCode: 502,
      body: {
        sent: false,
        provider: 'resend',
        to: targetEmail,
        scheduled,
        skipped,
        error:
          lastErrorMessage ||
          'Nenhum lembrete pôde ser agendado ou enviado via Resend.',
      },
    };
  }

  return {
    statusCode: 200,
    body: {
      sent: anySuccess,
      immediateSent,
      sameDayFallbackSent,
      provider: 'resend',
      to: targetEmail,
      messageId: immediateMessageId,
      attachmentsCount: immediateSent ? attachments.length : 0,
      scheduled,
      skipped,
      ...(allBeyond30Days
        ? {
            warning:
              'Os lembretes selecionados estão a mais de 30 dias de distância (limite atual de agendamento do Resend).',
          }
        : {}),
    },
  };
}

export async function cancelScheduledEmails(
  rawIds: unknown
): Promise<SendAppointmentEmailResult> {
  const emailIds = Array.isArray(rawIds)
    ? rawIds
        .filter(
          (id): id is string =>
            typeof id === 'string' && SAFE_RESEND_ID_PATTERN.test(id.trim())
        )
        .map((id) => id.trim())
        .slice(0, 10)
    : [];

  if (emailIds.length === 0) {
    return {
      statusCode: 400,
      body: { error: 'Nenhum ID de e-mail agendado válido informado.' },
    };
  }

  const resendApiKey = (process.env.RESEND_API_KEY || '').trim();
  if (!resendApiKey) {
    return {
      statusCode: 200,
      body: {
        cancelledIds: [],
        failedIds: emailIds,
        needsConfiguration: true,
      },
    };
  }

  const resend = new Resend(resendApiKey);
  const cancelledIds: string[] = [];
  const failedIds: string[] = [];

  for (const id of emailIds) {
    try {
      const { error } = await resend.emails.cancel(id);
      if (error) {
        failedIds.push(id);
      } else {
        cancelledIds.push(id);
      }
    } catch {
      failedIds.push(id);
    }
  }

  return {
    statusCode: 200,
    body: {
      cancelledIds,
      failedIds,
    },
  };
}
