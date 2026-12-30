// @vitest-environment jsdom
import { useEffect } from 'react';
import { Pressable, Text } from 'react-native';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useLinkEnter } from '../lib/use-link-enter';

const onLink = vi.fn();
const onOther = vi.fn();
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const Hook = () => { useLinkEnter(); return null; };
const ENTER = { key: 'Enter' };
const link = () => screen.getByTestId('link');
const other = () => screen.getByTestId('other');

// The hook next to a link, and next to another control with the given role.
function mount({ role = 'button', disabled = false }: { role?: 'button' | 'menuitem'; disabled?: boolean } = {}) {
  return render(<><Hook />
    <Pressable testID="link" accessibilityRole="link" disabled={disabled} onPress={onLink}><Text>Send feedback</Text></Pressable>
    <Pressable testID="other" accessibilityRole={role} onPress={onOther}><Text>Sync</Text></Pressable>
  </>);
}

// Enter as Chromium sends it: a <button> or an <a href> gets the browser's own click on keydown, a <div> gets none.
function enter(element: HTMLElement, { downs = 1, init = {} }: { downs?: number; init?: KeyboardEventInit } = {}) {
  for (let i = 0; i < downs; i += 1) {
    const allowed = fireEvent.keyDown(element, { ...ENTER, ...init, repeat: i > 0 });
    if (allowed && element.matches('button, a[href]')) fireEvent.click(element);
  }
  fireEvent.keyUp(element, { ...ENTER, ...init });
}

it('Enter opens a link once, each time it is pressed', () => {
  mount();
  enter(link());
  expect(onLink).toHaveBeenCalledTimes(1);
  enter(link());
  expect(onLink).toHaveBeenCalledTimes(2);
});

it('holding Enter opens a link once', () => {
  mount();
  enter(link(), { downs: 3 });
  expect(onLink).toHaveBeenCalledTimes(1);
});

it('Enter opens no disabled link', () => {
  mount({ disabled: true });
  enter(link());
  expect(onLink).not.toHaveBeenCalled();
});

it.each(['button', 'menuitem'] as const)('Enter still presses a %s once', (role) => {
  mount({ role });
  enter(other());
  expect(onOther).toHaveBeenCalledTimes(1);
  expect(onLink).not.toHaveBeenCalled();
});

it.each(['before', 'after'])('a scan that takes the Enter opens nothing, listening from %s the hook', (order) => {
  let scanning = true;
  const Scanner = () => {
    useEffect(() => {
      const take = (event: KeyboardEvent) => { if (scanning) { event.preventDefault(); event.stopPropagation(); } };
      window.addEventListener('keydown', take, true);
      return () => window.removeEventListener('keydown', take, true);
    }, []);
    return null;
  };
  render(<>{order === 'before' && <Scanner />}<Hook />{order === 'after' && <Scanner />}
    <Pressable testID="link" accessibilityRole="link" onPress={onLink} /></>);
  enter(link());
  expect(onLink).not.toHaveBeenCalled();
  scanning = false;
  enter(link());
  expect(onLink).toHaveBeenCalledTimes(1);
});

it('Enter opens a link only when it goes down and up on it', () => {
  mount({ role: 'menuitem' });
  fireEvent.keyDown(link(), ENTER);
  fireEvent.keyUp(other(), ENTER);
  fireEvent.keyDown(other(), ENTER);
  fireEvent.keyUp(link(), ENTER);
  // Held while the focus moves from the control to the link: the repeats belong to the control's Enter.
  fireEvent.keyDown(other(), ENTER);
  fireEvent.keyDown(link(), { ...ENTER, repeat: true });
  fireEvent.keyUp(link(), ENTER);
  expect(onLink).not.toHaveBeenCalled();
  enter(link());
  expect(onLink).toHaveBeenCalledTimes(1);
});

it('another key, or the window losing the focus, ends the Enter', () => {
  mount();
  fireEvent.keyDown(link(), ENTER);
  fireEvent.keyDown(link(), { key: 'Tab' });
  fireEvent.keyUp(link(), ENTER);
  fireEvent.keyDown(link(), ENTER);
  fireEvent.blur(window);
  fireEvent.keyUp(link(), ENTER);
  expect(onLink).not.toHaveBeenCalled();
  enter(link());
  expect(onLink).toHaveBeenCalledTimes(1);
});

it('one Enter opens one link: the one it went down on, when Enter itself comes up', () => {
  mount();
  const second = document.body.appendChild(document.createElement('div'));
  second.setAttribute('role', 'link');
  second.addEventListener('click', onOther);
  fireEvent.keyDown(link(), ENTER);
  fireEvent.keyUp(second, ENTER);
  expect(onOther).not.toHaveBeenCalled();
  fireEvent.keyDown(link(), ENTER);
  fireEvent.keyUp(link(), { key: 'Tab' });
  expect(onLink).not.toHaveBeenCalled();
  fireEvent.keyUp(link(), ENTER);
  fireEvent.keyUp(link(), ENTER);
  expect(onLink).toHaveBeenCalledTimes(1);
  second.remove();
});

it.each<KeyboardEventInit>([{ ctrlKey: true }, { altKey: true }, { metaKey: true }, { shiftKey: true }, { isComposing: true }])(
  'Enter with %o opens nothing', (init) => {
    mount();
    enter(link(), { init });
    expect(onLink).not.toHaveBeenCalled();
    enter(link());
    expect(onLink).toHaveBeenCalledTimes(1);
  });

it('leaves the links the browser clicks itself, and clicks an <a> without an href', () => {
  render(<><Hook />
    <a data-testid="other" role="link" href="#guide" onClick={onOther}>Guide</a>
    <button data-testid="button" role="link" onClick={onOther}>Guide</button>
    <a data-testid="link" role="link" onClick={onLink}>Guide</a></>);
  enter(other());
  expect(onOther).toHaveBeenCalledTimes(1);
  enter(screen.getByTestId('button'));
  expect(onOther).toHaveBeenCalledTimes(2);
  enter(link());
  expect(onLink).toHaveBeenCalledTimes(1);
});

it('clicks nothing after unmount', () => {
  const stays = document.body.appendChild(document.createElement('div'));
  stays.setAttribute('role', 'link');
  stays.addEventListener('click', onLink);
  const { unmount } = mount();
  enter(stays);
  expect(onLink).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(stays, ENTER);
  unmount();
  fireEvent.keyUp(stays, ENTER);
  enter(stays);
  expect(onLink).toHaveBeenCalledTimes(1);
  stays.remove();
});
