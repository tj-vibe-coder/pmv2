import { withCurrentUserContact } from './currentUserContact';
import type { SalesContact } from '../../types/Quotation';

const seed = (): SalesContact[] => [
  {
    id: 'tj',
    name: 'Tyrone James Caballero',
    position: 'General Manager',
    email: 'tj@iocontroltech.com',
    phone: '',
    actiPosition: 'Technical Manager - Automation',
    actiEmail: 'tj.acti@example.com',
  },
  { id: 'nh', name: 'Nylle Harold Managa', position: 'Admin & Compliance', email: '', phone: '' },
];

describe('withCurrentUserContact', () => {
  it('keeps the seed signing email when TJ is the logged-in user', () => {
    const list = withCurrentUserContact(seed(), {
      id: 'u1', full_name: 'Tyrone James Caballero', email: 'tj.personal@example.com', designation: '',
    });
    const tj = list.find((c) => c.id === 'tj')!;
    expect(tj.email).toBe('tj@iocontroltech.com');
    expect(tj.actiEmail).toBe('tj.acti@example.com');
    expect(list).toHaveLength(2);
  });

  it('matches by first and last name and still keeps the seed email', () => {
    const list = withCurrentUserContact(seed(), { full_name: 'Tyrone Caballero', email: 'other@example.com' });
    expect(list.find((c) => c.id === 'tj')!.email).toBe('tj@iocontroltech.com');
  });

  it('uses the login email when the seed contact has none', () => {
    const list = withCurrentUserContact(seed(), { full_name: 'Nylle Harold Managa', email: 'nylle@example.com' });
    expect(list.find((c) => c.id === 'nh')!.email).toBe('nylle@example.com');
  });

  it('applies the user designation as the position', () => {
    const list = withCurrentUserContact(seed(), { full_name: 'Tyrone James Caballero', designation: 'President' });
    expect(list.find((c) => c.id === 'tj')!.position).toBe('President');
  });

  it('adds a user who is not in the seed at the top of the list', () => {
    const list = withCurrentUserContact(seed(), { id: 7, full_name: 'New Person', email: 'new@example.com' });
    expect(list[0]).toMatchObject({ id: '7', name: 'New Person', email: 'new@example.com' });
    expect(list).toHaveLength(3);
  });

  it('returns the list unchanged with no user', () => {
    const contacts = seed();
    expect(withCurrentUserContact(contacts, null)).toBe(contacts);
  });
});
