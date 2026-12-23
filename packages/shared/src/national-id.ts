export function isValidThaiNationalId(id: string): boolean {
  if (!/^\d{13}$/.test(id)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(id[i]) * (13 - i);
  return (11 - (sum % 11)) % 10 === Number(id[12]);
}

/** "1101700230708" -> "1-xxxx-xxxxx-xx-8" (first and last digit only). */
export function maskNationalId(id: string): string {
  if (id.length !== 13) return 'x-xxxx-xxxxx-xx-x';
  return `${id[0]}-xxxx-xxxxx-xx-${id[12]}`;
}
