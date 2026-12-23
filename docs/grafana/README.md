# Grafana dashboard (staging)

Grafana Cloud (แผนฟรี) อ่านตัวเลขจาก Workers Analytics Engine dataset `admission_metrics_staging` ผ่าน SQL API ของ Cloudflare
ระบบไม่ต้องแก้โค้ดหรือ deploy ใหม่ เพราะ api เขียน metric ลง dataset นี้อยู่แล้ว (`apps/api/src/lib/metrics.ts`)

## โครงสร้างข้อมูลใน dataset

| คอลัมน์ | ความหมาย |
| --- | --- |
| `index1`, `blob1` | ชื่อ event เช่น `request`, `payment_paid`, `otp_failed` |
| `blob2` | route pattern |
| `blob3` | label เช่น ชื่องาน cron หรือเหตุผลที่ OTP ผิด |
| `blob4` | environment |
| `double1` | เวลาที่ใช้ (ms) |
| `double2` | HTTP status |
| `double3` | จำนวน (ค่าเริ่มต้น 1) |
| `_sample_interval` | น้ำหนักจากการ sampling ทุกการนับจึงใช้ `SUM(_sample_interval)` |

## ตั้งค่า (ทำครั้งเดียว)

1. สมัคร Grafana Cloud แผนฟรีที่ grafana.com
2. ใน Grafana: **Administration → Plugins and data → Plugins** ค้นหา **Altinity plugin for ClickHouse** (`vertamedia-clickhouse-datasource`) แล้วกด Install
3. ใน Cloudflare: **My Profile → API Tokens → Create Token → Create Custom Token**
   - Permission: **Account · Account Analytics · Read**
   - Account Resources: เฉพาะบัญชีของระบบนี้
   - ห้ามส่ง token นี้ในแชท ให้วางลงใน Grafana โดยตรง
4. ใน Grafana: **Connections → Data sources → Add data source → Altinity plugin for ClickHouse**
   - Name: `Cloudflare Analytics Engine`
   - URL: `https://api.cloudflare.com/client/v4/accounts/<CF_ACCOUNT_ID>/analytics_engine/sql`
   - Auth: ปิดทั้งหมด
   - Custom HTTP Headers: Header `Authorization` · Value `Bearer <token>`
   - กด **Save & test**
5. **Dashboards → New → Import** อัปโหลด `admission-staging-dashboard.json` แล้วเลือก data source จากข้อ 4

## Panel ใน dashboard

- **SLO (30 วัน):** availability เทียบเป้า 99.9%, error budget ที่เหลือ, burn rate 1 ชม., latency p95 เทียบเป้า 500 ms
- **Golden Signals:** traffic ตาม status, error rate 5xx, latency p50/p95/p99, saturation
- **RED ต่อ route:** จำนวนคำขอ, error 5xx, p95
- **ธุรกิจ:** ขอ OTP → ส่งใบ → จ่ายสำเร็จ และเหตุการณ์ชำระเงิน
- **ความปลอดภัย คิว และ cron:** OTP ผิด, webhook ถูกปฏิเสธ, DLQ, เวลาที่งาน cron ใช้

Saturation เป็นค่าตัวแทน (เวลาของงาน cron) เพราะระบบยังไม่ได้เก็บ CPU หรือโควตาของ Workers
Burn rate จะว่างเมื่อไม่มีคำขอใน 1 ชั่วโมงล่าสุด

## Alert ใน Grafana

สร้างไว้ในโฟลเดอร์ `Admission System` กลุ่ม `admission-slo` ส่งผ่าน contact point `admission-email`

| Alert | เงื่อนไข |
| --- | --- |
| Error rate 5xx > 5% | ใน 5 นาทีล่าสุด มีคำขออย่างน้อย 20 ครั้ง และเกินต่อเนื่อง 1 นาที |
| Latency p95 > 500 ms | เงื่อนไขเวลาและจำนวนคำขอเดียวกัน |

Grafana Cloud ส่งอีเมลได้เฉพาะสมาชิกในองค์กร Grafana เท่านั้น
alert ตั้งไว้ใน Grafana โดยตรง ไม่ได้อยู่ในไฟล์ JSON ของ dashboard

## หมายเหตุ

- dataset ชื่ออื่น (เช่น production) ให้แก้ตัวแปร `dataset` ใน dashboard settings
- macro `$timeSeries` และ `$timeFilter` ต้องตั้ง Column:DateTime เป็น `timestamp` ซึ่งตั้งไว้ในไฟล์แล้ว
- alert ในตัว Worker (cron ทุก 5 นาที) ยังทำงานแยกจาก alert ของ Grafana
