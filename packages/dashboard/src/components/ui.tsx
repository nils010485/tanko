/**
 * Small shared UI primitives (dark theme, Tailwind).
 * Colors come from the @theme tokens in index.css (accent, surface, line…).
 */
import { type ButtonHTMLAttributes, type ReactNode, type Ref, useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n/index.js';
import { IconChevronDown } from './icons.js';

export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
    return <div className={`rounded-2xl border border-line bg-surface ${className}`}>{children}</div>;
}

export function SectionTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
    return (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h2 className="flex flex-wrap items-center gap-2 font-display text-2xl font-bold tracking-tight">{children}</h2>
            {right}
        </div>
    );
}

export type BadgeTone = 'zinc' | 'green' | 'orange' | 'red' | 'red-solid' | 'blue' | 'purple';

export function Badge({ children, tone = 'zinc' }: { children: ReactNode; tone?: BadgeTone }) {
    const tones: Record<BadgeTone, string> = {
        zinc: 'bg-white/5 text-muted border-line',
        green: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/25',
        orange: 'bg-accent/10 text-accent-soft border-accent/25',
        red: 'bg-red-500/10 text-red-400 border-red-500/25',
        'red-solid': 'bg-red-500 text-white border-red-500',
        blue: 'bg-sky-500/10 text-sky-400 border-sky-500/25',
        purple: 'bg-violet-500/10 text-violet-400 border-violet-500/25'
    };
    return (
        <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md border px-1.5 py-0.5 text-[11px] font-semibold ${tones[tone]}`}>
            {children}
        </span>
    );
}

type ButtonVariant = 'primary' | 'ghost' | 'danger';

const buttonVariants: Record<ButtonVariant, string> = {
    primary: 'bg-accent text-canvas font-semibold enabled:hover:bg-accent-soft disabled:bg-line disabled:text-faint',
    ghost: 'border border-line bg-surface text-fg hover:bg-card hover:border-faint disabled:opacity-40',
    danger: 'border border-red-500/40 text-red-400 hover:bg-red-500/10 disabled:opacity-40'
};

interface ButtonProps extends Pick<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick' | 'title' | 'type' | 'autoFocus'> {
    children: ReactNode;
    variant?: ButtonVariant;
    disabled?: boolean;
    small?: boolean;
    /** Shows a spinner instead of the content and blocks clicks. */
    loading?: boolean;
    /** Extra Tailwind classes (e.g. 'w-full' for a stacked mobile CTA). */
    className?: string;
}

export function Button({
    children,
    onClick,
    variant = 'primary',
    disabled = false,
    small = false,
    loading = false,
    title,
    type,
    autoFocus,
    className = ''
}: ButtonProps) {
    return (
        <button
            type={type}
            title={title}
            // biome-ignore lint/a11y/noAutofocus: deliberate focus target in modal dialogs (e.g. ConfirmDialog)
            autoFocus={autoFocus}
            disabled={disabled || loading}
            onClick={onClick}
            aria-busy={loading}
            className={`tap-target relative inline-flex items-center justify-center whitespace-nowrap rounded-[9px] transition duration-130 motion-safe:enabled:active:scale-[0.98] disabled:cursor-not-allowed ${small ? 'min-h-8 px-2.5 py-1 text-xs' : 'min-h-10 px-4 py-2 text-sm'} ${buttonVariants[variant]} ${className}`}
        >
            <span className={`inline-flex items-center justify-center gap-1.5 ${loading ? 'opacity-0' : ''}`}>{children}</span>
            {loading && (
                <span className="absolute inset-0 grid place-items-center">
                    <Spinner size={small ? 12 : 14} />
                </span>
            )}
        </button>
    );
}

/** Icon-only square button; pass a single icon as child and an accessible title. */
export function IconButton({ children, onClick, variant = 'ghost', disabled = false, loading = false, title }: Omit<ButtonProps, 'small'>) {
    return (
        <button
            type="button"
            title={title}
            aria-label={title}
            aria-busy={loading}
            disabled={disabled || loading}
            onClick={onClick}
            className={`tap-target inline-flex h-8 w-8 items-center justify-center rounded-lg transition duration-130 motion-safe:enabled:active:scale-95 disabled:cursor-not-allowed ${buttonVariants[variant]}`}
        >
            {loading ? <Spinner size={13} /> : children}
        </button>
    );
}

type ProgressTone = 'orange' | 'green';

export function ProgressBar({ value, tone = 'orange' }: { value: number; tone?: ProgressTone }) {
    const tones: Record<ProgressTone, string> = {
        orange: 'bg-accent',
        green: 'bg-emerald-500'
    };
    return (
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-line">
            <div
                className={`h-full origin-left rounded-full transition-[transform,background-color] duration-260 ${tones[tone]}`}
                style={{ transform: `scaleX(${Math.min(100, Math.max(0, value)) / 100})` }}
            />
        </div>
    );
}

export function Toggle({ checked, onChange, label, ariaLabel }: { checked: boolean; onChange: (value: boolean) => void; label?: string; ariaLabel?: string }) {
    return (
        <label className="flex flex-none cursor-pointer select-none items-center gap-2">
            <button
                type="button"
                role="switch"
                aria-label={ariaLabel}
                aria-checked={checked}
                onClick={() => onChange(!checked)}
                className={`relative h-5 w-9 flex-none rounded-full transition-colors ${checked ? 'bg-accent' : 'bg-line'}`}
            >
                <span
                    className={`absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white transition-transform duration-150 ${checked ? 'translate-x-4' : ''}`}
                />
            </button>
            {label && <span className="text-sm text-fg">{label}</span>}
        </label>
    );
}

const fieldClasses =
    'max-w-full rounded-[10px] border border-line bg-surface px-3 py-2 text-sm text-fg outline-none transition-colors placeholder:text-faint focus:border-accent/60';

export function Input({
    value,
    onChange,
    onEnter,
    onFocus,
    placeholder,
    type = 'text',
    id,
    className = '',
    inputRef
}: {
    value: string;
    onChange: (value: string) => void;
    onEnter?: () => void;
    onFocus?: () => void;
    placeholder?: string;
    type?: string;
    id?: string;
    className?: string;
    /** External focus control (Ctrl+K in Discover). */
    inputRef?: Ref<HTMLInputElement>;
}) {
    return (
        <input
            id={id}
            ref={inputRef}
            type={type}
            value={value}
            placeholder={placeholder}
            onChange={event => onChange(event.target.value)}
            onFocus={onFocus}
            onKeyDown={event => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing && onEnter) {
                    event.preventDefault();
                    onEnter();
                }
            }}
            className={`${fieldClasses} ${className}`}
        />
    );
}

export function Select({
    value,
    onChange,
    options,
    ariaLabel,
    className = ''
}: {
    value: string;
    onChange: (value: string) => void;
    options: Array<{ value: string; label: string }>;
    ariaLabel?: string;
    className?: string;
}) {
    return (
        <select aria-label={ariaLabel} value={value} onChange={event => onChange(event.target.value)} className={`${fieldClasses} ${className}`}>
            {options.map(option => (
                <option key={option.value} value={option.value}>
                    {option.label}
                </option>
            ))}
        </select>
    );
}

/** One settings line: label + optional hint on the left, control on the right. */
export function SettingRow({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
    return (
        <div className="flex flex-wrap items-center justify-between gap-3 py-4">
            <div className="min-w-0 flex-[1_1_12rem] wrap-anywhere">
                <div className="text-sm">{label}</div>
                {hint && <div className="text-xs text-faint">{hint}</div>}
            </div>
            <div className="max-w-full flex-none">{children}</div>
        </div>
    );
}

export function EmptyState({ title, hint, icon, children }: { title: string; hint?: string; icon?: ReactNode; children?: ReactNode }) {
    return (
        <div className="flex flex-col items-center rounded-2xl border border-dashed border-line px-6 py-12 text-center">
            {icon && <div className="mb-3 text-faint">{icon}</div>}
            <div className="text-sm font-medium text-muted">{title}</div>
            {hint && <div className="mt-1 text-xs text-faint">{hint}</div>}
            {children && <div className="mt-4">{children}</div>}
        </div>
    );
}

export function ErrorBanner({ message, onRetry }: { message: string; onRetry?: () => void }) {
    const { t } = useI18n();
    return (
        <div className="flex items-center gap-3 rounded-2xl border border-red-500/30 bg-red-500/5 px-4 py-3 text-sm text-red-300">
            <span className="min-w-0 flex-1">{message}</span>
            {onRetry && (
                <Button small variant="ghost" onClick={onRetry}>
                    {t('ui.retry')}
                </Button>
            )}
        </div>
    );
}

/** Friendly error display: translated headline with the raw technical
 *  message collapsed behind a toggle (color inherits from the parent). */
export function ErrorDetail({ error, className = '' }: { error: string; className?: string }) {
    const { t } = useI18n();
    const [open, setOpen] = useState(false);
    return (
        <div className={`min-w-0 ${className}`}>
            <div>{t('common.errorGeneric')}</div>
            {error.trim() !== '' && (
                <>
                    <button
                        type="button"
                        onClick={() => setOpen(current => !current)}
                        aria-expanded={open}
                        className="mt-1 inline-flex items-center gap-1 text-xs text-current opacity-70 transition-opacity hover:opacity-100"
                    >
                        <IconChevronDown size={11} className={`flex-none transition-transform ${open ? 'rotate-180' : ''}`} />
                        {t('common.errorDetail')}
                    </button>
                    {open && (
                        <div className="mt-1 rounded-lg border border-red-400/15 bg-red-400/5 p-2 text-left font-mono text-[11px] leading-relaxed break-all text-red-300/90">
                            {error}
                        </div>
                    )}
                </>
            )}
        </div>
    );
}

export function Modal({
    children,
    onClose,
    overlayClassName,
    panelClassName,
    ariaLabel
}: {
    children: ReactNode;
    onClose: () => void;
    overlayClassName: string;
    panelClassName: string;
    ariaLabel: string;
}) {
    const ref = useRef<HTMLDialogElement>(null);
    useLayoutEffect(() => {
        const dialog = ref.current;
        if (!dialog) return;
        dialog.showModal();
        return () => dialog.close();
    }, []);
    const dismiss = () => {
        const dialog = ref.current;
        if (!dialog || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            onClose();
            return;
        }
        const fade = dialog.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120, easing: 'ease-out' });
        fade.onfinish = () => {
            if (dialog.open) onClose();
        };
    };
    return (
        <dialog
            ref={ref}
            aria-label={ariaLabel}
            className={`fixed inset-0 m-0 h-dvh w-screen max-h-none max-w-none items-center justify-center p-4 text-fg backdrop:bg-transparent backdrop-blur-sm open:flex animate-fade-in ${overlayClassName}`}
            onKeyDown={event => {
                if (event.key === 'Escape') event.stopPropagation();
            }}
            onCancel={event => {
                event.preventDefault();
                dismiss();
            }}
            onClick={event => {
                if (event.target === event.currentTarget) dismiss();
            }}
        >
            <div className={`animate-dialog-in ${panelClassName}`}>{children}</div>
        </dialog>
    );
}

export function Skeleton({ className = '' }: { className?: string }) {
    return <div className={`animate-pulse rounded-xl bg-line/70 ${className}`} />;
}

export function Spinner({ size = 16 }: { size?: number }) {
    return <span className="inline-block flex-none animate-spin rounded-full border-2 border-line border-t-accent" style={{ width: size, height: size }} />;
}
