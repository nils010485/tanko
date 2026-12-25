/**
 * Minimal toast system: <ToastProvider> at the root, useToast() anywhere.
 * Toasts auto-dismiss and stack in the bottom-right corner.
 */
import { createContext, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from 'react';

type ToastTone = 'success' | 'error' | 'info';

interface Toast {
    id: number;
    tone: ToastTone;
    message: string;
    /** Playing its exit animation - removed once it ends. */
    leaving: boolean;
}

export interface ToastApi {
    success: (message: string) => void;
    error: (message: string) => void;
    info: (message: string) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export function useToast(): ToastApi {
    const api = useContext(ToastContext);
    if (!api) {
        throw new Error('useToast() must be used inside <ToastProvider>');
    }
    return api;
}

const TONES: Record<ToastTone, string> = {
    success: 'border-emerald-500/40 text-emerald-300',
    error: 'border-red-500/40 text-red-300',
    info: 'border-sky-500/40 text-sky-300'
};

const DISMISS_MS = 4000;
/** Matches --animate-toast-out. */
const EXIT_MS = 130;

export function ToastProvider({ children }: { children: ReactNode }) {
    const [toasts, setToasts] = useState<Toast[]>([]);
    const nextId = useRef(1);
    const timers = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

    const clearTimer = useCallback((id: number) => {
        const handle = timers.current.get(id);
        if (handle !== undefined) {
            clearTimeout(handle);
            timers.current.delete(id);
        }
    }, []);

    useEffect(() => {
        return () => {
            for (const handle of timers.current.values()) {
                clearTimeout(handle);
            }
            timers.current.clear();
        };
    }, []);

    const dismiss = useCallback(
        (id: number) => {
            clearTimer(id);
            setToasts(current => current.map(toast => (toast.id === id ? { ...toast, leaving: true } : toast)));
            const exitHandle = setTimeout(() => {
                timers.current.delete(id);
                setToasts(current => current.filter(toast => toast.id !== id));
            }, EXIT_MS);
            timers.current.set(id, exitHandle);
        },
        [clearTimer]
    );

    const push = useCallback(
        (tone: ToastTone, message: string) => {
            const id = nextId.current++;
            setToasts(current => {
                const kept = current.slice(-4);
                if (current.length > 4) {
                    for (const dropped of current.slice(0, current.length - 4)) {
                        clearTimer(dropped.id);
                    }
                }
                return [...kept, { id, tone, message, leaving: false }];
            });
            const dismissHandle = setTimeout(() => dismiss(id), DISMISS_MS);
            timers.current.set(id, dismissHandle);
        },
        [clearTimer, dismiss]
    );

    const api = useRef<ToastApi>({
        success: message => push('success', message),
        error: message => push('error', message),
        info: message => push('info', message)
    }).current;

    return (
        <ToastContext.Provider value={api}>
            {children}
            <div className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2">
                {toasts.map(toast => (
                    <div
                        key={toast.id}
                        role="status"
                        className={`pointer-events-auto rounded-lg border bg-card/95 shadow-lg shadow-black/40 backdrop-blur ${TONES[toast.tone]} ${
                            toast.leaving ? 'animate-toast-out' : 'animate-toast-in'
                        }`}
                    >
                        <button
                            type="button"
                            onClick={() => dismiss(toast.id)}
                            className="block w-full cursor-pointer break-words px-3.5 py-2.5 text-left text-sm"
                        >
                            {toast.message}
                        </button>
                    </div>
                ))}
            </div>
        </ToastContext.Provider>
    );
}
