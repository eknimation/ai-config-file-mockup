# ai-config-file-mockup

Mock AI Engine สำหรับ **File-type jobs** (offline video search — face/vehicle) ใช้สวมแทน engine จริงในระหว่างพัฒนา เพื่อให้ backend (Central) ทำงานได้ครบวงจร:

รับ `POST /api/ai_config` → ตอบ ack `{"success":true}` → ยิง progress webhook `queued→processing→done` (~30 วิ) → ยิง fake detection events (FACE/LPR) กลับเข้า pipeline

Node.js ไฟล์เดียว ไม่มี dependency (`http` + `crypto` built-in เท่านั้น)

## รัน

```bash
cp .env.example .env   # แล้วกรอก CENTRAL_BASE_URL กับ WEBHOOK_HMAC_SECRET ของระบบคุณ
docker compose up -d
docker compose logs -f   # ดู request/webhook ทั้งหมด
```

หรือรันตรงๆ ไม่ใช้ docker: `set -a; source .env; set +a; node server.js`

## CENTRAL_BASE_URL

ตั้งเป็น base URL ของ backend ที่รับ webhook (endpoint `/webhook/events` และ `/webhook/ai/jobs/progress` ต้องอยู่ใต้ root นี้):

```
CENTRAL_BASE_URL=http://your-backend.example.com
```

ถ้า backend route ด้วย Host header (เช่นอยู่หลัง ingress/reverse proxy) แล้วต้องการชี้ IP ตรงๆ ให้เพิ่ม `extra_hosts` ใน `docker-compose.yml`:

```yaml
    extra_hosts:
      - "your-backend.example.com:<backend-ip>"
```

(ถ้ารันไม่ใช้ docker: เพิ่มบรรทัดเดียวกันใน `/etc/hosts` ของเครื่องแทน)

**เช็คจากเครื่องที่รัน mock** — ต้องได้ `401` (ถึง webhook แล้ว แค่ signature ไม่ผ่านตามคาด · ถ้า `404` = Host ไม่ถูก route):

```bash
curl -s -o /dev/null -w "%{http_code}\n" -m 5 -X POST \
  "$CENTRAL_BASE_URL/webhook/events" -H 'Content-Type: application/json' -d '{}'
```

## ชี้ backend มาที่ mock

ตั้ง env ของ backend ให้ config URL ของ AI engine ชี้มาที่เครื่องที่รัน mock:

```
AI_CONFIG_URL=http://<mock-host-ip>:8899/api/ai_config
```

แล้ว restart backend — จากนั้น job แบบ file (offline video) จะวิ่งผ่าน mock นี้

## Endpoints

| Method | Path | ทำอะไร |
|---|---|---|
| POST | `/api/ai_config` | ack success; ถ้า `src_type:"file"` เริ่มจำลอง job (stream = ack เฉยๆ) |
| DELETE | `/api/jobs/:jobID` | ยกเลิก simulation ของ job_id นั้น |
| GET | `/healthz` | liveness |
| GET | `/jobs` | job ที่กำลังจำลองอยู่ (debug) |

## Webhook signing

- `POST /webhook/ai/jobs/progress` — header `X-AI-Timestamp` + `X-AI-Signature` = `sha256=HMAC(secret, ts + "." + body)`
- `POST /webhook/events` — header `X-Signature` = `sha256=HMAC(secret, body)`

## ทดสอบด้วย curl

```bash
curl -s -X POST localhost:8899/api/ai_config -H 'Content-Type: application/json' -d '{
  "schema_version": "1.0",
  "module": "lpr",
  "job_id": "11111111-1111-1111-1111-111111111111",
  "assignment_id": "22222222-2222-2222-2222-222222222222",
  "src_type": "file",
  "src": "http://example/video.mp4",
  "roi": []
}'
```

ควรได้ `{"success":true,...}` แล้วใน log จะเห็น progress + events ยิงไปที่ `CENTRAL_BASE_URL` จนจบ

## Env

| ตัวแปร | ค่าเริ่มต้น | ความหมาย |
|---|---|---|
| `PORT` | `8899` | พอร์ตของ mock |
| `CENTRAL_BASE_URL` | — | base URL ของ backend (webhook อยู่ที่ root) — ดูหัวข้อด้านบน |
| `WEBHOOK_HMAC_SECRET` | — | เซ็น `/webhook/events` (`X-Signature`) — ต้องตรงกับ secret ฝั่ง backend |
| `WEBHOOK_PROGRESS_HMAC_SECRET` | ว่าง (fallback ตัวบน) | เซ็น `/webhook/ai/jobs/progress` (`X-AI-Signature` บน `ts.body`) — เว้นว่างถ้า backend ใช้ secret เดียวกัน |
| `JOB_DURATION_SEC` | `30` | เวลาจำลองต่อ job |
| `EVENTS_PER_JOB` | `5` | จำนวน fake event ต่อ job |
