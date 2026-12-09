/**
 * Developer switch (SUPPORT-OVERVIEW.md §11): the stock auto-support controls are
 * hidden in the patched app unless this localStorage key holds '1'. Nothing in the UI
 * sets it; the comparison tool sets it to run stock baselines. Read when the panel
 * mounts (a reload applies a change).
 */
export const DEV_SHOW_STOCK_KEY = 'dragonfruit.peelSupport.devShowStock';

export function stockControlsVisible(): boolean {
    try {
        return typeof localStorage !== 'undefined' && localStorage.getItem(DEV_SHOW_STOCK_KEY) === '1';
    } catch {
        return false;
    }
}
