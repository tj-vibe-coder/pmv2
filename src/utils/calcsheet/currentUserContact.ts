import type { SalesContact } from '../../types/Quotation';

export interface CurrentUserLike {
  id?: string | number | null;
  full_name?: string | null;
  username?: string | null;
  email?: string | null;
  designation?: string | null;
  contact_number?: string | null;
}

const normalizeName = (value: string | undefined | null) => (value || '').trim().toLowerCase();
const firstLastKey = (value: string | undefined | null) => {
  const parts = normalizeName(value).split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  return `${parts[0]} ${parts[parts.length - 1]}`;
};

// Fold the logged-in user into the quotation signatory list, so their current
// title shows when they sign and they can pick themselves even when they are
// not in the seed.
//
// The email on a seed contact wins over the user's login email. The seed holds
// each person's signing address for the letterhead (for example TJ signs IOCT
// quotations as tj@iocontroltech.com), while the login email may be a personal
// address. This matches mergeSalesContactsWithUsers in quotationStore. ACTI
// quotations use the contact's actiEmail before either (see lookupStaff).
export function withCurrentUserContact(
  salesContacts: SalesContact[],
  currentUser: CurrentUserLike | null | undefined,
): SalesContact[] {
  const userName = (currentUser?.full_name?.trim() || currentUser?.username || currentUser?.email || '').trim();
  const userPosition = (currentUser?.designation || '').trim();
  if (!userName && !userPosition) return salesContacts;
  const userEmail = (currentUser?.email || '').trim();
  const userNameKey = normalizeName(userName);
  const userFirstLast = firstLastKey(userName);
  const isCurrentUser = (contact: SalesContact) =>
    (!!userNameKey && normalizeName(contact.name) === userNameKey) ||
    (!!userFirstLast && firstLastKey(contact.name) === userFirstLast) ||
    (!!userEmail && normalizeName(contact.email) === normalizeName(userEmail));

  const merged = salesContacts.map((contact) =>
    isCurrentUser(contact)
      ? { ...contact, position: userPosition || contact.position, email: contact.email || userEmail }
      : contact,
  );
  if (merged.some(isCurrentUser) || !userName) return merged;
  return [
    {
      id: String(currentUser?.id || 'current-user'),
      name: userName,
      position: userPosition,
      email: userEmail,
      phone: (currentUser?.contact_number || '').trim(),
    },
    ...merged,
  ];
}
