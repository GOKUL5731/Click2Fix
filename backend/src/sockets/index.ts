import type http from 'http';
import { verifySession } from '../middleware/auth';
import { query } from '../database/client';
import { z } from 'zod';
import { Server, type Socket } from 'socket.io';
import { config } from '../config';
import type { AuthTokenPayload } from '../models/types';

type BookingAccess = {user_id: string; worker_id: string; booking_status: string; tracking_enabled: boolean};

export function configureSockets(server: http.Server) {
  const io = new Server(server, {
    cors: {
      origin: config.corsOrigins,
      credentials: true
    }
  });

  io.use((socket, next) => {
    const token =
      socket.handshake.auth?.token ??
      socket.handshake.headers.authorization?.replace(/^Bearer\s+/i, '');

    if (!token) {
      next(new Error('Missing socket token'));
      return;
    }

    try {
      socket.data.auth = verifySession(token);
      next();
    } catch {
      next(new Error('Invalid socket token'));
    }
  });

  io.on('connection', (socket) => {
    joinRoleRooms(socket);

    socket.use(async ([event, payload], next) => {
      try {
        const auth = socket.data.auth as AuthTokenPayload & { exp: number };
        if (auth.exp <= Date.now() / 1000) {
          socket.disconnect(true);
          return;
        }
        const bookingId = z.string().uuid().parse(payload?.bookingId);
        const result = await query<BookingAccess>(
          'SELECT user_id, worker_id, booking_status, tracking_enabled FROM bookings WHERE id = $1',
          [bookingId]
        );
        const row = result.rows[0];
        if (!row || !canPublish(auth, event, row, payload)) {
          next(new Error('Booking access denied'));
          return;
        }
        next();
      } catch {
        next(new Error('Booking request rejected'));
      }
    });

    socket.on('booking.join', ({ bookingId }: { bookingId: string }) => {
      socket.join(`booking:${bookingId}`);
    });

    socket.on('location.updated', (payload: { bookingId: string; latitude: number; longitude: number }) => {
      io.to(`booking:${payload.bookingId}`).emit('location.updated', {
        ...payload,
        workerId: socket.data.auth.sub,
        updatedAt: new Date().toISOString()
      });
    });

    socket.on('chat.message', (payload: { bookingId: string; message: string; mediaUrl?: string }) => {
      io.to(`booking:${payload.bookingId}`).emit('chat.message', {
        ...payload,
        senderId: socket.data.auth.sub,
        senderRole: socket.data.auth.role,
        sentAt: new Date().toISOString()
      });
    });

    socket.on('booking.status_changed', (payload: { bookingId: string; status: string }) => {
      io.to(`booking:${payload.bookingId}`).emit('booking.status_changed', {
        ...payload,
        actorId: socket.data.auth.sub,
        changedAt: new Date().toISOString()
      });
    });
  });

  return io;
}

export function canPublish(auth: AuthTokenPayload, event: string,
  row: BookingAccess,
  payload: Record<string, unknown>): boolean {
  const worker = auth.role === 'worker' && row.worker_id === auth.sub;
  if (!worker && !(auth.role === 'user' && row.user_id === auth.sub) && auth.role !== 'admin') return false;
  switch (event) {
    case 'booking.join': return true;
    case 'location.updated':
      return worker && row.tracking_enabled && !['completed', 'cancelled'].includes(row.booking_status) &&
        z.number().min(-90).max(90).safeParse(payload.latitude).success &&
        z.number().min(-180).max(180).safeParse(payload.longitude).success;
    case 'chat.message':
      return typeof payload.message === 'string' && payload.message.trim().length > 0 && payload.message.length <= 4000;
    case 'booking.status_changed': return payload.status === row.booking_status;
    default: return false;
  }
}

function joinRoleRooms(socket: Socket) {
  const auth = socket.data.auth as AuthTokenPayload;

  if (auth.role === 'user') {
    socket.join(`user:${auth.sub}`);
  }

  if (auth.role === 'worker') {
    socket.join(`worker:${auth.sub}`);
  }

  if (auth.role === 'admin') {
    socket.join('admin:emergencies');
    socket.join('admin:dashboard');
  }
}

