/** A dock that scrolls is widened by its scroll bar, so its fixed-width panels are not cut off. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { FloatingPanelStack } from '@/components/layout/FloatingPanelStack';
import { renderWithProviders, settle } from '@/utils/__tests__/helpers/renderDom';

/** The dom has no layout: give the docks a box of 332 px whose scroll bar takes `bar` px. */
async function dockWidths(bar: number): Promise<Array<string | undefined>> {
  window.localStorage.clear();
  const proto = HTMLElement.prototype;
  const saved = (['offsetWidth', 'clientWidth'] as const).map((name) => [name, Object.getOwnPropertyDescriptor(proto, name)] as const);
  const fake = (name: string, value: number) => Object.defineProperty(proto, name, {
    configurable: true,
    get(this: HTMLElement) { return this.dataset.dock === 'right' ? value : 0; },
  });
  fake('offsetWidth', 332);
  fake('clientWidth', 332 - bar);
  try {
    const tree = await renderWithProviders(
      <FloatingPanelStack leftInsetPx={0} railIsColumn={false}><div key="a">A</div></FloatingPanelStack>,
    );
    await settle(20);
    const widths = ['right', 'left'].map((side) => tree.container.querySelector<HTMLElement>(`[data-dock="${side}"]`)?.style.width);
    await tree.unmount();
    return widths;
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(proto, name, descriptor);
      else delete (proto as unknown as Record<string, unknown>)[name];
    }
  }
}

test('a dock without a scroll bar keeps its fixed width', async () => {
  assert.deepEqual(await dockWidths(0), ['332px', '332px']);
});

test('a dock with a scroll bar grows by the bar; the other dock does not', async () => {
  assert.deepEqual(await dockWidths(21), ['353px', '332px']);
});
