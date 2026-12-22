import { expect, it } from 'vitest';
import { recordTabTriggerClasses } from '../components/record-tab-classes';

it('underlines only the selected record tab', () => {
  const selected = recordTabTriggerClasses(true).split(/\s+/);
  expect(selected).toContain('border-primary');
  expect(selected).not.toContain('border-transparent');

  const unselected = recordTabTriggerClasses(false).split(/\s+/);
  expect(unselected).toContain('border-transparent');
  expect(unselected).not.toContain('border-primary');
});
