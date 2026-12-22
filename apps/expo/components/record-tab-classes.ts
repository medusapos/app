export const recordTabListClasses = 'h-auto w-full flex-row rounded-none border-b border-border bg-transparent p-0';

export function recordTabTriggerClasses(selected: boolean) {
  return `flex-1 -mb-px rounded-none border-b-2 bg-transparent py-2.5 shadow-none ${selected ? 'border-primary' : 'border-transparent'}`;
}
