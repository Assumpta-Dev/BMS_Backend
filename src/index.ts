import 'dotenv/config';
import express, { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import swaggerUi from 'swagger-ui-express';
import { init } from './db';
import { auth, csrfOrigin } from './auth';
import { swaggerSpec } from './swagger';
import authRoutes from './routes/auth';
import users from './routes/users';
import inventory from './routes/inventory';
import orders from './routes/orders';
import bookings from './routes/bookings';
import reports from './routes/reports';
import dashboard from './routes/dashboard';
import barReports from './routes/barReports';
import reservationOrders from './routes/reservationOrders';
import rooms from './routes/rooms';
import premises from './routes/premises';
import menu from './routes/menu';
import kitchen from './routes/kitchen';
import expenses from './routes/expenses';
import financialReports from './routes/financialReports';
import notifications from './routes/notifications';
import shifts from './routes/shifts';

if (!process.env.JWT_SECRET || process.env.JWT_SECRET === 'dev-secret-change-me') {
  throw new Error('JWT_SECRET must be configured with a private value before starting the API');
}

const app = express();
const allowedClientOrigins = (process.env.CLIENT_URL || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);
const corsOptions: cors.CorsOptions = {
  origin: allowedClientOrigins.length ? allowedClientOrigins : false,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true,
};
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));
app.use(express.json());
app.use('/api', csrfOrigin);

app.get('/api/health', (_req, res) => res.json({ ok: true }));
app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec));
app.use('/api/auth', authRoutes);
app.use('/api/users', auth, users);
app.use('/api/inventory', auth, inventory);
app.use('/api/orders', auth, orders);
app.use('/api/bookings', auth, bookings);
app.use('/api/reports', auth, reports);
app.use('/api/bar-reports', auth, barReports);
app.use('/api/reservations', auth, reservationOrders);
app.use('/api/dashboard', auth, dashboard);
app.use('/api/rooms', auth, rooms);
app.use('/api/premises', auth, premises);
app.use('/api/menu', auth, menu);
app.use('/api/kitchen', auth, kitchen);
app.use('/api/expenses', auth, expenses);
app.use('/api/financial-reports', auth, financialReports);
app.use('/api/notifications', auth, notifications);
app.use('/api/shifts', auth, shifts);

app.use((e: any, _req: Request, res: Response, _next: NextFunction) => {
  if (!e.status) console.error(e);
  res.status(e.status || 500).json({ error: e.status ? e.message : 'Server error' });
});

const port = Number(process.env.PORT || 4000);
init()
  .then(() => app.listen(port, () => console.log(`API running on http://localhost:${port}`)))
  .catch((e) => { console.error('Startup failed:', e); process.exit(1); });
