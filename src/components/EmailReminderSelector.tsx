import React from 'react';
import { BellRing } from 'lucide-react';
import { EmailReminderConfig, EmailReminderOffset } from '../types/scheduling';

export const DEFAULT_COMMITMENT_REMINDER_CONFIG: EmailReminderConfig = {
  sendImmediate: false,
  reminders: ['week_before', 'day_before', 'morning_of'],
};

export const DEFAULT_CLIENT_REMINDER_CONFIG: EmailReminderConfig = {
  sendImmediate: true,
  reminders: ['week_before', 'day_before', 'morning_of'],
};

interface EmailReminderSelectorProps {
  enabled: boolean;
  onEnabledChange: (enabled: boolean) => void;
  config: EmailReminderConfig;
  onConfigChange: (config: EmailReminderConfig) => void;
  workdayStartTime?: string;
  isCommitment?: boolean;
  compact?: boolean;
}

const REMINDER_OPTIONS: Array<{
  id: EmailReminderOffset;
  title: string;
  getSubtitle: (startTime: string) => string;
}> = [
  {
    id: 'week_before',
    title: '1 semana antes',
    getSubtitle: (t) => `7 dias antes às ${t}`,
  },
  {
    id: 'day_before',
    title: '1 dia antes',
    getSubtitle: (t) => `Véspera às ${t}`,
  },
  {
    id: 'morning_of',
    title: 'Na manhã do dia',
    getSubtitle: (t) => `Início do expediente (${t})`,
  },
];

export const EmailReminderSelector: React.FC<EmailReminderSelectorProps> = ({
  enabled,
  onEnabledChange,
  config,
  onConfigChange,
  workdayStartTime = '08:00',
  isCommitment = true,
  compact = false,
}) => {
  const toggleOffset = (offset: EmailReminderOffset) => {
    const exists = config.reminders.includes(offset);
    const nextReminders = exists
      ? config.reminders.filter((r) => r !== offset)
      : [...config.reminders, offset];
    onConfigChange({ ...config, reminders: nextReminders });
  };

  return (
    <div
      className={`rounded-xl bg-slate-50 border border-slate-200 ${
        compact ? 'p-3' : 'p-3.5'
      } space-y-3`}
    >
      <label className="flex items-start gap-2.5 cursor-pointer min-h-[36px]">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => onEnabledChange(e.target.checked)}
          className="mt-0.5 w-4 h-4 rounded border-slate-300 text-[#0B2545] focus:ring-[#1D4ED8] shrink-0"
        />
        <span className="text-xs text-slate-700 leading-relaxed">
          <strong className="text-[#0B2545] flex items-center gap-1.5">
            <BellRing className="w-3.5 h-3.5 text-[#1D4ED8] shrink-0" />
            <span>
              {isCommitment
                ? 'Programar lembretes por e-mail'
                : 'Enviar e-mail e lembretes programados'}
            </span>
          </strong>
          {isCommitment
            ? 'Escolha quando o e-mail de lembrete será disparado. O horário já bloqueia conflitos na pauta mesmo sem e-mail.'
            : 'Receba a confirmação e lembretes automáticos antes da consulta.'}
        </span>
      </label>

      {enabled && (
        <div className="pt-2.5 border-t border-slate-200 space-y-2.5">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            {REMINDER_OPTIONS.map((opt) => {
              const checked = config.reminders.includes(opt.id);
              return (
                <label
                  key={opt.id}
                  className={`min-h-[44px] px-2.5 py-2 rounded-lg border text-xs flex items-start gap-2 cursor-pointer transition-colors ${
                    checked
                      ? 'bg-white border-[#1D4ED8] text-[#0B2545]'
                      : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-white'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleOffset(opt.id)}
                    className="mt-0.5 w-4 h-4 rounded border-slate-300 text-[#0B2545] focus:ring-[#1D4ED8] shrink-0"
                  />
                  <span className="leading-tight">
                    <span className="font-semibold block">{opt.title}</span>
                    <span className="text-[11px] text-slate-500 font-mono-tabular">
                      {opt.getSubtitle(workdayStartTime)}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>

          <label className="flex items-center gap-2 min-h-[36px] text-xs text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={config.sendImmediate}
              onChange={(e) =>
                onConfigChange({ ...config, sendImmediate: e.target.checked })
              }
              className="w-4 h-4 rounded border-slate-300 text-[#0B2545] focus:ring-[#1D4ED8] shrink-0"
            />
            <span>
              Enviar também um e-mail de confirmação <strong>imediatamente agora</strong>
            </span>
          </label>

          <p className="text-[11px] text-slate-500 leading-relaxed">
            Os lembretes são agendados via Resend (até 30 dias de antecedência) e cancelados automaticamente se você cancelar o registro na pauta.
          </p>
        </div>
      )}
    </div>
  );
};
