import { installationLeadSentence, installationLeadTimeMissing } from './defaultTerms';

describe('installation lead time helpers', () => {
  it('turns a period into the Delivery line, keeping a typed sentence', () => {
    expect(installationLeadSentence('3-4 weeks')).toBe('Installation, testing and commissioning is 3-4 weeks, from delivery of materials to site and site readiness.');
    expect(installationLeadSentence('Installation takes 10 working days')).toBe('Installation takes 10 working days.');
  });

  it('asks for it only when engineering services are quoted and none is set', () => {
    const svc = [{ isHeader: false }];
    expect(installationLeadTimeMissing({ services: svc })).toBe(true);
    expect(installationLeadTimeMissing({ services: svc, installationLeadTime: '2 weeks' })).toBe(false);
    expect(installationLeadTimeMissing({ services: [] })).toBe(false);
    expect(installationLeadTimeMissing({ services: [{ isHeader: true }] })).toBe(false);
    expect(installationLeadTimeMissing({ services: svc, termsOverrides: { deliveryLines: '- Installation is 5 days.' } })).toBe(false);
  });
});
