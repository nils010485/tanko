/**
 * localStorage wrapper: storage can be unavailable or throw (private mode,
 * blocked cookies), which must never break a render or a preference write.
 */
export const safeStorage = {
    get(key: string): string | null {
        try {
            return localStorage.getItem(key);
        } catch {
            return null;
        }
    },
    set(key: string, value: string): void {
        try {
            localStorage.setItem(key, value);
        } catch {
            /* ignore */
        }
    }
};
