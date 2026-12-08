import { avatarInitials } from '@tallyui/components';

// No customer (a guest) reads "GU", as WCPOS v2's avatar does; a named customer keeps TallyUI's initials.
export function customerInitials(name?: string | null): string {
  return name ? avatarInitials(name) : 'GU';
}
