-- Demo programs (user-confirmed: faculty, name, fee in baht, seats). Fees are satang (baht x 100).
-- Seats are small (3-5) so admitting past capacity is easy to show in a demo.
-- Idempotent: fixed ids + ON CONFLICT DO NOTHING, so re-running never duplicates rows and never
-- overwrites edits an admin made later in "รอบและสาขา". Applied by scripts/seed.ts.
INSERT INTO programs (id, faculty, name, fee_satang, seats, active) VALUES
  ('prog-com-eng',     'วิศวกรรมศาสตร์',     'วิศวกรรมคอมพิวเตอร์', 50000, 5, 1),
  ('prog-com-sci',     'วิทยาศาสตร์',        'วิทยาการคอมพิวเตอร์', 40000, 5, 1),
  ('prog-digital-mkt', 'บริหารธุรกิจ',        'การตลาดดิจิทัล',      35000, 4, 1),
  ('prog-digital-media', 'นิเทศศาสตร์',      'สื่อดิจิทัล',         30000, 4, 1),
  ('prog-architecture', 'สถาปัตยกรรมศาสตร์', 'สถาปัตยกรรม',        60000, 3, 1),
  ('prog-medicine',    'แพทยศาสตร์',         'แพทยศาสตร์',          80000, 3, 1)
ON CONFLICT (id) DO NOTHING;
