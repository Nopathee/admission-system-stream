/** satang (integer) -> "1,250.00" */
export function formatBaht(satang: number): string {
  const neg = satang < 0;
  const abs = Math.abs(Math.round(satang));
  const baht = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = (abs % 100).toString().padStart(2, '0');
  return `${neg ? '-' : ''}${baht}.${frac}`;
}
