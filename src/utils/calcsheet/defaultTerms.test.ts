import { defaultDeliveryText, deliveryLeadSentence, deliveryLeadTimeMissing, handoverPrinted } from './defaultTerms';

describe('deliveryLeadTimeMissing', () => {
  it('is missing when neither the first Delivery line nor a Delivery override is set', () => {
    expect(deliveryLeadTimeMissing({ deliveryTerms: '' })).toBe(true);
    expect(deliveryLeadTimeMissing({ deliveryTerms: '  ', termsOverrides: { deliveryLines: ' ' } })).toBe(true);
    expect(deliveryLeadTimeMissing({})).toBe(true);
  });

  it('is set by either field', () => {
    expect(deliveryLeadTimeMissing({ deliveryTerms: 'Delivery is 2 weeks.' })).toBe(false);
    expect(deliveryLeadTimeMissing({ deliveryTerms: '', termsOverrides: { deliveryLines: '- Delivery is ex-stock.' } })).toBe(false);
  });
});

describe('deliveryLeadSentence', () => {
  it('turns a lead time into the first Delivery line', () => {
    expect(deliveryLeadSentence('4-6 weeks')).toBe('Delivery is 4-6 weeks, upon receipt of a technically and commercially clarified purchase order.');
    expect(deliveryLeadSentence(' 3 days. ')).toBe('Delivery is 3 days, upon receipt of a technically and commercially clarified purchase order.');
  });

  it('keeps a full sentence starting with "Delivery" as typed', () => {
    expect(deliveryLeadSentence('- Delivery is ex-stock, 1 week.')).toBe('Delivery is ex-stock, 1 week.');
  });

  it('feeds the default Delivery block', () => {
    expect(defaultDeliveryText(deliveryLeadSentence('8 weeks')).split('\n')[0])
      .toBe('- Delivery is 8 weeks, upon receipt of a technically and commercially clarified purchase order.');
  });
});

describe('handoverPrinted', () => {
  it('is off unless switched on or the quotation has its own handover text', () => {
    expect(handoverPrinted(undefined)).toBe(false);
    expect(handoverPrinted({})).toBe(false);
    expect(handoverPrinted({ handover: '' })).toBe(false);
    expect(handoverPrinted({ hideHandover: false })).toBe(true);
    expect(handoverPrinted({ handover: '- As-built drawings' })).toBe(true);
    expect(handoverPrinted({ handover: '- As-built drawings', hideHandover: true })).toBe(false);
  });
});
