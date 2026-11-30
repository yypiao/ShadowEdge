import { Icon } from './Icon.js';
import { useStore } from '../store.js';

export function Toasts() {
  const { toasts, dismissToast } = useStore();
  if (toasts.length === 0) return null;
  return (
    <div className="toast-stack">
      {toasts.map((toast) => (
        <button key={toast.id} type="button" className={`toast toast-${toast.level}`} onClick={() => dismissToast(toast.id)}>
          <Icon name={toast.level === 'error' || toast.level === 'warn' ? 'alert' : 'check'} size={17} />
          <span>{toast.message}</span>
        </button>
      ))}
    </div>
  );
}
