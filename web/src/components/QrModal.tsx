import { useI18n } from '../i18n';
import React, { useState, useEffect } from 'react';
import { X, QrCode, CheckCircle2, RotateCw } from 'lucide-react';
import { requestReconnect, requestPairingCode, type AuthStatus } from '../api';

interface QrModalProps {
  isOpen: boolean;
  authStatus: AuthStatus;
  dashboardPassword: string;
  authError: string;
  onPasswordChange: (password: string) => void;
  onClose: () => void;
  onRefreshStatus?: () => void;
}

export const QrModal: React.FC<QrModalProps> = ({
  isOpen,
  authStatus,
  dashboardPassword,
  authError,
  onPasswordChange,
  onClose,
  onRefreshStatus
}) => {
  const { t } = useI18n();
  const [isRequesting, setIsRequesting] = useState(false);
  const [phoneNumber, setPhoneNumber] = useState('');
  const [pairingError, setPairingError] = useState('');

  const [hasDashboardPassword, setHasDashboardPassword] = useState(false);
  const [requiresPassword, setRequiresPassword] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    fetch('/api/auth/required')
      .then((response) => response.json())
      .then((data) => {
        const required = Boolean(data.required);
        setHasDashboardPassword(required);
        setRequiresPassword(required);
      })
      .catch(() => {});
  }, [isOpen]);

  // Só consulta o status quando a autenticação está satisfeita (ou é dispensável).
  // Sem isso, cada poll gera 401 e o QR desaparece com senha configurada.
  const canPoll = isOpen && (!requiresPassword || Boolean(dashboardPassword));

  useEffect(() => {
    if (!canPoll) return;
    void onRefreshStatus?.();
  }, [canPoll, dashboardPassword, onRefreshStatus]);

  // Polling frequente (2s) enquanto o modal estiver aberto para manter o status e QR Code atualizados
  useEffect(() => {
    if (!canPoll) return;
    const interval = setInterval(() => { if (onRefreshStatus) void onRefreshStatus(); }, 2000);
    return () => clearInterval(interval);
  }, [canPoll, dashboardPassword, onRefreshStatus]);

  if (!isOpen) return null;

  /** Renova o QR de uma sessão não registrada; nunca apaga pareamento existente. */
  const handleManualReconnect = async () => {
    setIsRequesting(true);
    setPairingError('');
    try {
      await requestReconnect(false, dashboardPassword || undefined, true);
      await onRefreshStatus?.();
    } catch (err) {
      setPairingError(err instanceof Error ? err.message : 'Unable to reconnect.');
    } finally {
      setIsRequesting(false);
    }
  };

  const handlePairingCode = async () => {
    setIsRequesting(true);
    setPairingError('');
    try {
      await requestPairingCode(phoneNumber, dashboardPassword || undefined);
      setPhoneNumber('');
      await onRefreshStatus?.();
    } catch (err) {
      setPairingError(err instanceof Error ? err.message : 'Unable to request pairing code.');
    } finally {
      setIsRequesting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-3 sm:p-4 animate-fade-in">
      <div className="bg-gray-900 border border-gray-800 rounded-2xl max-w-sm w-full p-4 sm:p-6 shadow-2xl text-center">
        <div className="flex items-center justify-between pb-3 border-b border-gray-800 mb-4">
          <div className="flex items-center gap-2 text-white font-semibold text-sm">
            <QrCode className="w-4 h-4 text-emerald-400" />
            {t("WhatsApp Connection")}
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-white p-1 rounded-lg">
            <X className="w-5 h-5" />
          </button>
        </div>

      {authError && <p role="alert" className="mb-3 text-xs text-red-400">{authError}</p>}
      {hasDashboardPassword && (
        <input
          aria-label="Dashboard password"
          type="password"
          autoComplete="current-password"
          value={dashboardPassword}
          onChange={(event) => onPasswordChange(event.target.value)}
          placeholder={t("Dashboard password")}
          className="mb-3 w-full rounded-lg bg-gray-800 border border-gray-700 px-3 py-2 text-xs text-white"
        />
      )}
      {authStatus.status === 'connected' ? (
          <div className="py-6">
            <div className="w-14 h-14 bg-emerald-500/20 text-emerald-400 rounded-full flex items-center justify-center mx-auto mb-3">
              <CheckCircle2 className="w-8 h-8" />
            </div>
            <h3 className="text-base font-semibold text-emerald-400 mb-1">{t("Connected Successfully")}</h3>
            <p className="text-xs text-gray-300">
              {t("Signed in as:")} <span className="font-semibold text-white">{authStatus.userName || authStatus.userJid}</span>
            </p>
          </div>
        ) : (
          <div>
            <p className="text-xs text-gray-400 mb-4">
              {t("Open WhatsApp on your phone > Linked devices > Link a device.")}
            </p>
            {authStatus.pairingCode ? (
              <div className="mb-3 rounded-xl border border-emerald-700 bg-gray-800 p-4" aria-live="polite">
                <p className="text-xs text-gray-300 mb-2">{t("Enter this code in WhatsApp on your phone:")}</p>
                <p className="font-mono text-2xl tracking-widest text-emerald-300 select-all">{authStatus.pairingCode}</p>
              </div>
            ) : authStatus.pairingAvailable ? (
              <form className="mb-3 flex flex-col gap-2" onSubmit={(event) => { event.preventDefault(); void handlePairingCode(); }}>
                <input
                  aria-label={t("Phone number with country code")}
                  inputMode="tel"
                  autoComplete="tel"
                  value={phoneNumber}
                  onChange={(event) => setPhoneNumber(event.target.value)}
                  placeholder={t("Phone number with country code")}
                  className="min-w-0 rounded-lg bg-gray-800 border border-gray-700 px-3 py-2 text-xs text-white"
                />
                <button
                  type="submit"
                  disabled={isRequesting || !phoneNumber.trim()}
                  className="rounded-lg bg-emerald-700 px-3 py-2 text-xs text-white disabled:opacity-40"
                >
                  {isRequesting ? t("Generating...") : t("Get code")}
                </button>
              </form>
            ) : null}
            {pairingError && <p role="alert" className="text-xs text-red-400 mb-3">{pairingError}</p>}
            <div className="bg-white p-3 rounded-xl inline-block mx-auto mb-3 shadow-inner">
              {authStatus.qrCodeDataUrl ? (
                <img src={authStatus.qrCodeDataUrl} alt={t("WhatsApp QR Code")} className="w-56 h-56 mx-auto" />
              ) : (
                <div className="w-56 h-56 flex flex-col items-center justify-center text-gray-500 text-xs">
                  <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-emerald-500 mb-2"></div>
                  {t("Waiting for QR code...")}
                </div>
              )}
            </div>

            <div className="mt-2">
              <button
                type="button"
                onClick={handleManualReconnect}
                disabled={isRequesting}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-gray-800 hover:bg-gray-700 text-gray-200 border border-gray-700 transition disabled:opacity-50"
              >
                <RotateCw className={`w-3 h-3 ${isRequesting ? 'animate-spin' : ''}`} />
                <span>{isRequesting ? t("Generating...") : t("Generate New QR Code")}</span>
              </button>
            </div>

            <p className="text-[11px] text-gray-500 mt-3">
              {t("The QR code refreshes automatically every 20 seconds.")}
            </p>
          </div>
        )}

        <div className="mt-4 pt-3 border-t border-gray-800">
          <button
            onClick={onClose}
            className="w-full py-2 bg-gray-800 hover:bg-gray-700 text-xs font-medium text-gray-200 rounded-lg transition"
          >
            {t("Close")}
          </button>
        </div>
      </div>
    </div>
  );
};
