// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { expect, it, vi } from 'vitest';
import { MESSAGES } from '@/messages';
import { CategoryPicker } from './category-picker';
import { type Category } from '@/lib/types';

it.each(['en','tr'] as const)('%s hints track the active fuels and eligible group, and long press never selects', async locale => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const scroll = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.useFakeTimers();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const words = MESSAGES[locale];
  const choose = vi.fn();
  const mount = async (fuels: string[], categories: Category[], category: Category) => {
    await act(async () => root.render(
      <IntlProvider locale={locale} messages={words} timeZone="UTC">
        <CategoryPicker category={category} categories={categories} pending={null} onGroup={choose} onCategory={choose} fuels={fuels}/>
      </IntlProvider>));
  };
  const press = async (element: HTMLElement, key: string) => act(async () => {
    element.dispatchEvent(new KeyboardEvent('keydown', {key,bubbles:true}));
  });
  const pointer = async (element: HTMLElement, name: string, pointerType: string) => act(async () => {
    const event = new MouseEvent(name, {bubbles:true, cancelable:true});
    Object.defineProperty(event, 'pointerType', {value:pointerType});
    element.dispatchEvent(event);
  });
  const advance = async (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });
  const option = (name:string) => Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(el => el.textContent === name)!;
  const list = () => document.querySelector<HTMLElement>('[role="listbox"]')!;
  const tooltip = () => document.querySelector('[role="tooltip"]')?.textContent;
  try {
    await mount(['Alpha'], ['Fuel','Fire Suppression'], 'Fuel');
    await press(host.querySelectorAll('button')[1]!, 'ArrowDown');
    await pointer(option(words.categories.Fuel), 'pointerover', 'mouse');
    await advance(499);
    expect(tooltip()).toBeUndefined();
    await advance(1);
    expect(tooltip()).toContain('Alpha');
    await mount(['Beta','Gamma'], ['Fuel','Fire Suppression'], 'Fuel');
    expect(tooltip()).toContain('Beta, Gamma');
    await pointer(option(words.categories.Fuel), 'pointerout', 'mouse');
    expect(tooltip()).toBeUndefined();
    await press(list(), 'Escape');
    await press(host.querySelectorAll('button')[0]!, 'ArrowDown');
    const group = option(words.dataEntry.presentation.fugitiveEmissions);
    await pointer(group, 'pointerdown', 'touch');
    await advance(500);
    expect(tooltip()).toContain(words.categories['Fire Suppression']);
    expect(tooltip()).not.toContain(words.categories['Fugitive Gas']);
    await pointer(group, 'pointerup', 'touch');
    await pointer(group, 'click', 'touch');
    expect(choose).not.toHaveBeenCalled();
    expect(tooltip()).toBeUndefined();
    await press(list(), 'Home');
    await advance(500);
    expect(tooltip()).toBe(words.dataEntry.presentation.hint.scope1);
    await press(document.activeElement as HTMLElement, 'ArrowDown');
    await press(document.activeElement as HTMLElement, 'ArrowDown');
    expect(document.activeElement).toBe(option(words.dataEntry.presentation.processEmissions));
    await press(document.activeElement as HTMLElement, 'Enter');
    await advance(500);
    expect(tooltip()).toBe(words.dataEntry.presentation.hint.processEmissions);
    expect(choose).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    HTMLElement.prototype.scrollIntoView = scroll;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
