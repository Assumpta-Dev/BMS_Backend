# Business Management System: Backend

Node.js + Express + TypeScript + Neon (Postgres). Optional email (SMTP).

## Setup
1. `cp .env.example .env` and fill in:
   - `DATABASE_URL` (Neon connection string)
   - `JWT_SECRET` (any long random string)
   - `ADMIN_EMAIL`, `ADMIN_PASSWORD` (the first System Admin)
   - `CLIENT_URL` (your frontend URL, for CORS)
2. `npm install`
3. `npm run dev` (API on http://localhost:4000)

Tables and the first System Admin are created automatically on first start.

## Production
`npm run build && npm start`

## Main endpoints (all under /api, JWT required except login)
- `POST /auth/login`, `GET /auth/me`
- `/users` (admin creates managers, manager creates staff)
- `/inventory`, `/orders` (+ `/:id/pay`, `/:id/cancel`), `/bookings`, `/reports`, `/dashboard`
