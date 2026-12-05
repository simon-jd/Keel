/** The B4.2 sample: ten questions over the LCA_WAGES semantic view (public labor condition application and BLS data). */
export const SAMPLE_QUESTIONS: readonly string[] = [
  'How many LCA cases are there in fiscal year 2025?',
  'What share of fiscal year 2025 cases were certified?',
  'Which five employers filed the most certified cases in fiscal year 2025?',
  'Which five worksite states have the most cases?',
  'What is the median annualized offered wage for software developers (SOC 15-1252)?',
  'Which ten occupations have the most requested worker positions?',
  'How does the median offered wage compare between California and Texas?',
  'How many cases list a worksite in Washington state, by fiscal year?',
  'For SOC 15-1252, what is the median BLS benchmark wage in the San Jose metro area?',
  'Which visa classes appear in the data and how many cases does each have?',
];

/** Standard median of sorted values (mean of the two middle values for an even count). */
export function median(sorted: number[]): number {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}
