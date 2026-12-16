import type { LaborRolePreset, GeneralReqLine } from '../types/Quotation';
import { nanoid } from 'nanoid';

// Defaults sourced from the Labor and Gen Reqt sheet of the IOCT/ACTI template.
// Daily rate + allowance are pre-contingency baseline numbers — adjust freely.
export const seedLaborPresets = (): LaborRolePreset[] => [
  // Engineering / Automation
  { id: nanoid(8), role: 'PLC Engineer — Offsite', group: 'engineering', dailyRate: 2000, allowance: 350 },
  { id: nanoid(8), role: 'PLC Engineer — Onsite',  group: 'engineering', dailyRate: 2500, allowance: 350 },
  { id: nanoid(8), role: 'HMI Engineer — Offsite', group: 'engineering', dailyRate: 2000, allowance: 350 },
  { id: nanoid(8), role: 'HMI Engineer — Onsite',  group: 'engineering', dailyRate: 2500, allowance: 350 },
  { id: nanoid(8), role: 'Project Manager',        group: 'engineering', dailyRate: 3500, allowance: 1000 },
  // Laborers
  { id: nanoid(8), role: 'Foreman',            group: 'labor', dailyRate: 1500, allowance: 250 },
  { id: nanoid(8), role: 'Technician',         group: 'labor', dailyRate: 1200, allowance: 250 },
  { id: nanoid(8), role: 'Electrician',        group: 'labor', dailyRate: 1200, allowance: 250 },
  { id: nanoid(8), role: 'Safety Officer',     group: 'labor', dailyRate: 1200, allowance: 250 },
  { id: nanoid(8), role: 'Autocad Operator',   group: 'labor', dailyRate: 1000, allowance: 250 },
  { id: nanoid(8), role: 'Welder',             group: 'labor', dailyRate: 1000, allowance: 250 },
  { id: nanoid(8), role: 'Scaffolder',         group: 'labor', dailyRate: 1000, allowance: 250 },
  { id: nanoid(8), role: 'Helper',             group: 'labor', dailyRate: 800,  allowance: 250 },
  { id: nanoid(8), role: 'Driver',             group: 'labor', dailyRate: 1000, allowance: 250 },
  { id: nanoid(8), role: 'Document Controller',group: 'labor', dailyRate: 1000, allowance: 250 },
];

// The rows a new (non-supply) quotation starts with. All print on the
// client's PDF, so no internal lines here — contingency stays in Pricing
// Controls, never as a printed "General Contingency" row (TJ, 2026-12-16).
// Lines with `pctOfProject` price themselves as that % of the supply +
// services amount; airfare, accommodation and site transportation are typed
// by hand. The %s are starting points, edited per quotation.
export const starterGeneralReqts = (): GeneralReqLine[] => {
  const auto = (code: string, description: string, pctOfProject: number): GeneralReqLine =>
    ({ id: nanoid(6), code, description, unitPrice: 0, qty: 1, uom: 'lot', pctOfProject });
  const manual = (code: string, description: string): GeneralReqLine =>
    ({ id: nanoid(6), code, description, unitPrice: 0, qty: 1, uom: 'lot' });
  return [
    auto('A-0010', 'Mobilization and demobilization of manpower, tools and materials', 1),
    manual('A-0020', 'Airfare'),
    manual('A-0030', 'Accommodation and meals'),
    manual('A-0040', 'Site transportation'),
    auto('A-0050', 'Tools, test equipment and consumables', 1.5),
    auto('A-0060', 'PPE and safety requirements', 0.5),
    auto('A-0070', 'Site entry requirements (medical exam, drug test, clearances, gate passes)', 0.25),
    auto('A-0080', "Insurance (contractor's all-risk, third-party liability)", 0.5),
    auto('A-0090', 'Project management and coordination', 3),
    auto('A-0100', 'Documentation and as-built drawings', 1),
  ];
};
