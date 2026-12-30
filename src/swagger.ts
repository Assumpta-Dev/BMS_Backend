import swaggerJsdoc from 'swagger-jsdoc';

const def: swaggerJsdoc.Options = {
  definition: {
    openapi: '3.0.0',
    info: { title: 'BMS API', version: '1.0.0', description: 'Business Management System API' },
    servers: [{ url: 'http://localhost:4000' }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      },
      schemas: {
        Error: {
          type: 'object',
          properties: { error: { type: 'string' } },
        },
      },
    },
    security: [{ bearerAuth: [] }],
    paths: {
      // ── AUTH ──────────────────────────────────────────────────────────────
      '/api/auth/login': {
        post: {
          tags: ['Auth'],
          summary: 'Login',
          security: [],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['email', 'password', 'portal'],
                  properties: {
                    email: { type: 'string', example: 'assumpta231@gmail.com' },
                    password: { type: 'string', example: 'SAdmin@123!' },
                    portal: { type: 'string', enum: ['admin', 'staff'], example: 'admin' },
                  },
                },
              },
            },
          },
          responses: {
            200: {
              description: 'JWT token + user info',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      token: { type: 'string' },
                      user: {
                        type: 'object',
                        properties: {
                          id: { type: 'string' }, name: { type: 'string' },
                          email: { type: 'string' }, role: { type: 'string' },
                          businessId: { type: 'string', nullable: true },
                          businessName: { type: 'string', nullable: true },
                        },
                      },
                    },
                  },
                },
              },
            },
            401: { description: 'Wrong credentials' },
            403: { description: 'Wrong portal' },
          },
        },
      },
      '/api/auth/me': {
        get: {
          tags: ['Auth'],
          summary: 'Get current user',
          responses: {
            200: { description: 'Current user profile' },
            401: { description: 'Unauthorized' },
          },
        },
      },
      '/api/auth/forgot-password': {
        post: {
          tags: ['Auth'],
          summary: 'Request a password reset link (always returns 200)',
          security: [],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['email'],
                  properties: { email: { type: 'string', format: 'email' } },
                },
              },
            },
          },
          responses: { 200: { description: 'Reset link sent if email exists' } },
        },
      },
      '/api/auth/reset-password': {
        post: {
          tags: ['Auth'],
          summary: 'Set a new password using a reset token',
          security: [],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['token', 'password'],
                  properties: {
                    token: { type: 'string' },
                    password: { type: 'string', minLength: 6 },
                  },
                },
              },
            },
          },
          responses: {
            200: { description: 'Password updated' },
            400: { description: 'Invalid or expired token' },
          },
        },
      },

      // ── USERS ─────────────────────────────────────────────────────────────
      '/api/users': {
        get: {
          tags: ['Users'],
          summary: 'List users (SYSTEM_ADMIN → managers; MANAGER → own staff)',
          responses: { 200: { description: 'Array of users' } },
        },
        post: {
          tags: ['Users'],
          summary: 'Create user',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name', 'email', 'password'],
                  properties: {
                    name: { type: 'string' },
                    email: { type: 'string' },
                    phone: { type: 'string' },
                    password: { type: 'string', minLength: 6 },
                    role: { type: 'string', enum: ['RECEPTION', 'SALES', 'KITCHEN', 'STORE_MANAGER'], description: 'Only for MANAGER callers' },
                    businessName: { type: 'string', description: 'Only for SYSTEM_ADMIN creating a MANAGER' },
                  },
                },
              },
            },
          },
          responses: {
            201: { description: 'User created', content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } } },
            400: { description: 'Validation error' },
            409: { description: 'Email already exists' },
          },
        },
      },
      '/api/users/{id}': {
        patch: {
          tags: ['Users'],
          summary: 'Edit staff details, toggle active, or reset password — MANAGER / SYSTEM_ADMIN',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    name: { type: 'string' },
                    email: { type: 'string' },
                    phone: { type: 'string' },
                    role: { type: 'string', enum: ['RECEPTION', 'SALES', 'KITCHEN', 'STORE_MANAGER'], description: 'MANAGER only — cannot promote to MANAGER' },
                    active: { type: 'boolean' },
                    password: { type: 'string', minLength: 6 },
                  },
                },
              },
            },
          },
          responses: { 200: { description: 'Updated' }, 404: { description: 'Not found' }, 409: { description: 'Email already taken' } },
        },
      },

      // ── INVENTORY ─────────────────────────────────────────────────────────
      '/api/inventory': {
        get: {
          tags: ['Inventory'],
          summary: 'List inventory items — MANAGER / RECEPTION / SALES / KITCHEN',
          responses: { 200: { description: 'Array of items with stock values' } },
        },
        post: {
          tags: ['Inventory'],
          summary: 'Add inventory item — MANAGER / SALES',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name', 'unitPrice', 'quantity'],
                  properties: {
                    name: { type: 'string' },
                    category: { type: 'string', default: 'General' },
                    unitPrice: { type: 'number', minimum: 0 },
                    quantity: { type: 'integer', minimum: 0 },
                    minStockLevel: { type: 'integer', minimum: 0, default: 5 },
                  },
                },
              },
            },
          },
          responses: { 201: { description: 'Created' }, 400: { description: 'Validation error' } },
        },
      },
      '/api/inventory/{id}': {
        put: {
          tags: ['Inventory'],
          summary: 'Update item name / category / price / min stock — MANAGER / SALES',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    name: { type: 'string' },
                    category: { type: 'string' },
                    unitPrice: { type: 'number' },
                    minStockLevel: { type: 'integer' },
                  },
                },
              },
            },
          },
          responses: { 200: { description: 'Updated' }, 404: { description: 'Not found' } },
        },
        delete: {
          tags: ['Inventory'],
          summary: 'Delete item — MANAGER',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: 'Deleted' } },
        },
      },
      '/api/inventory/{id}/stock': {
        post: {
          tags: ['Inventory'],
          summary: 'Add stock (RECEIVED movement) — MANAGER / SALES',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['quantity'],
                  properties: {
                    quantity: { type: 'integer', minimum: 1 },
                    notes: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { 200: { description: 'Stock updated' }, 404: { description: 'Not found' } },
        },
      },
      '/api/inventory/{id}/adjust': {
        post: {
          tags: ['Inventory'],
          summary: 'Adjust stock to exact quantity (ADJUSTED movement) — MANAGER only',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['newQuantity', 'reason'],
                  properties: {
                    newQuantity: { type: 'integer', minimum: 0 },
                    reason: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { 200: { description: 'Adjusted' }, 400: { description: 'Missing reason' }, 404: { description: 'Not found' } },
        },
      },
      '/api/inventory/{id}/movements': {
        get: {
          tags: ['Inventory'],
          summary: 'Stock movement history for an item — MANAGER / SALES',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: 'Array of stock movements' } },
        },
      },

      // ── ORDERS ────────────────────────────────────────────────────────────
      '/api/orders': {
        get: {
          tags: ['Orders'],
          summary: 'List orders — MANAGER / RECEPTION see all; SALES see all (to serve)',
          responses: { 200: { description: 'Array of orders' } },
        },
        post: {
          tags: ['Orders'],
          summary: 'Create order — MANAGER / RECEPTION only',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['items'],
                  properties: {
                    customer: { type: 'string' },
                    tableNo: { type: 'string' },
                    items: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['itemId', 'qty'],
                        properties: {
                          itemId: { type: 'string' },
                          qty: { type: 'integer', minimum: 1 },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          responses: {
            201: { description: 'Order created', content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } } },
            400: { description: 'Validation / stock error' },
            403: { description: 'SALES role cannot create orders' },
          },
        },
      },
      '/api/orders/{id}': {
        get: {
          tags: ['Orders'],
          summary: 'Get order with items',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: 'Order detail' }, 404: { description: 'Not found' } },
        },
      },
      '/api/orders/{id}/pay': {
        post: {
          tags: ['Orders'],
          summary: 'Partial or full payment — MANAGER / RECEPTION / SALES',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['method', 'amount'],
                  properties: {
                    method: { type: 'string', enum: ['CASH', 'MOMO', 'PHONE', 'BANK'] },
                    amount: { type: 'number', minimum: 0.01, description: 'Amount being paid now (partial allowed)' },
                    ref: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { 200: { description: 'Payment recorded; status becomes PAID when fully settled' }, 400: { description: 'Already closed or invalid amount' } },
        },
      },
      '/api/orders/{id}/add-items': {
        post: {
          tags: ['Orders'],
          summary: 'Add more items to a pending order — MANAGER / RECEPTION / SALES',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['items'],
                  properties: {
                    items: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['name', 'qty'],
                        properties: {
                          name: { type: 'string' },
                          qty: { type: 'integer', minimum: 1 },
                          unitPrice: { type: 'number' },
                          notes: { type: 'string' },
                          department: { type: 'string', enum: ['KITCHEN', 'BAR'] },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          responses: { 200: { description: 'Items added' }, 400: { description: 'Order closed or invalid item' } },
        },
      },
      '/api/orders/{id}/items/{itemId}/cancel': {
        post: {
          tags: ['Orders'],
          summary: 'Cancel a single order item — MANAGER / RECEPTION / SALES (MANAGER required if ticket past NEW)',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'itemId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['reason'],
                  properties: { reason: { type: 'string' } },
                },
              },
            },
          },
          responses: { 200: { description: 'Item cancelled' }, 403: { description: 'Ticket already in progress' }, 404: { description: 'Item not found' } },
        },
      },
      '/api/orders/{id}/cancel': {
        post: {
          tags: ['Orders'],
          summary: 'Cancel pending order — RECEPTION cancels own; MANAGER / SALES cancel any',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['reason'],
                  properties: { reason: { type: 'string' } },
                },
              },
            },
          },
          responses: { 200: { description: 'Cancelled' }, 400: { description: 'Not pending or missing reason' } },
        },
      },

      // ── BOOKINGS ──────────────────────────────────────────────────────────
      '/api/bookings': {
        get: {
          tags: ['Bookings'],
          summary: 'List bookings (last 200) — MANAGER / RECEPTION',
          responses: { 200: { description: 'Array of bookings' } },
        },
        post: {
          tags: ['Bookings'],
          summary: 'Create booking — MANAGER / RECEPTION',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['guestName', 'room', 'checkIn', 'checkOut'],
                  properties: {
                    guestName: { type: 'string' },
                    guestPhone: { type: 'string' },
                    idNumber: { type: 'string' },
                    room: { type: 'string' },
                    checkIn: { type: 'string', format: 'date', example: '2025-08-01' },
                    checkOut: { type: 'string', format: 'date', example: '2025-08-03' },
                    amount: { type: 'number' },
                    paymentMethod: { type: 'string' },
                    notes: { type: 'string' },
                    checkInNow: { type: 'boolean' },
                  },
                },
              },
            },
          },
          responses: { 201: { description: 'Booking created' }, 400: { description: 'Validation error' } },
        },
      },
      '/api/bookings/{id}/status': {
        patch: {
          tags: ['Bookings'],
          summary: 'Update booking status — MANAGER / RECEPTION',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['status'],
                  properties: {
                    status: { type: 'string', enum: ['BOOKED', 'CHECKED_IN', 'CHECKED_OUT', 'CANCELLED', 'NO_SHOW'] },
                    reason: { type: 'string', description: 'Required when cancelling' },
                  },
                },
              },
            },
          },
          responses: { 200: { description: 'Updated' }, 404: { description: 'Not found' } },
        },
      },
      '/api/bookings/{id}': {
        patch: {
          tags: ['Bookings'],
          summary: 'Edit booking details — MANAGER / RECEPTION',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    guestName: { type: 'string' }, guestSurname: { type: 'string' },
                    guestPhone: { type: 'string' }, guestPhone2: { type: 'string' },
                    guestEmail: { type: 'string' }, idNumber: { type: 'string' },
                    docType: { type: 'string' }, nationality: { type: 'string' },
                    comeFrom: { type: 'string' }, room: { type: 'string' },
                    roomType: { type: 'string' }, mealPlan: { type: 'string' },
                    checkIn: { type: 'string', format: 'date' },
                    checkOut: { type: 'string', format: 'date' },
                    amount: { type: 'number' }, advancePaid: { type: 'number' },
                    remainingPaid: { type: 'number' }, paymentMethod: { type: 'string' },
                    notes: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { 200: { description: 'Updated' }, 404: { description: 'Not found' }, 409: { description: 'Room overlap conflict' } },
        },
      },
      '/api/bookings/{id}/bill': {
        get: {
          tags: ['Bookings'],
          summary: 'Checkout bill: room charges + linked POS orders — MANAGER / RECEPTION',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            200: {
              description: 'Bill summary',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      booking: { type: 'object' },
                      orders: { type: 'array', items: { type: 'object' } },
                      roomCharges: { type: 'number' },
                      orderTotal: { type: 'number' },
                      totalPaid: { type: 'number' },
                      outstanding: { type: 'number' },
                    },
                  },
                },
              },
            },
            404: { description: 'Booking not found' },
          },
        },
      },
      '/api/bookings/guests': {
        get: {
          tags: ['Bookings'],
          summary: 'List current guests (BOOKED or CHECKED_IN) — MANAGER / RECEPTION',
          responses: { 200: { description: 'Array of active guest records' } },
        },
      },

      // ── REPORTS ───────────────────────────────────────────────────────────
      '/api/reports/summary': {
        get: {
          tags: ['Reports'],
          summary: "Today's sales summary for current user — RECEPTION / SALES",
          responses: { 200: { description: 'byMethod array + items array' } },
        },
      },
      '/api/reports': {
        get: {
          tags: ['Reports'],
          summary: 'List reports (manager sees all; staff sees own)',
          responses: { 200: { description: 'Array of reports' } },
        },
        post: {
          tags: ['Reports'],
          summary: 'Submit report — RECEPTION / SALES',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['title', 'body'],
                  properties: {
                    kind: { type: 'string', enum: ['HANDOVER', 'SALES'], default: 'HANDOVER' },
                    title: { type: 'string' },
                    body: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { 201: { description: 'Submitted' }, 400: { description: 'Validation error' } },
        },
      },
      '/api/reports/{id}': {
        patch: {
          tags: ['Reports'],
          summary: 'Edit own report — RECEPTION / SALES (only while SUBMITTED)',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    kind: { type: 'string', enum: ['HANDOVER', 'SALES'] },
                    title: { type: 'string' },
                    body: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { 200: { description: 'Updated' }, 404: { description: 'Not found or already reviewed' } },
        },
      },
      '/api/reports/{id}/review': {
        patch: {
          tags: ['Reports'],
          summary: 'Mark report as reviewed — MANAGER',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { note: { type: 'string' } },
                },
              },
            },
          },
          responses: { 200: { description: 'Reviewed' }, 404: { description: 'Not found' } },
        },
      },

      // ── BAR REPORTS ───────────────────────────────────────────────────────
      '/api/bar-reports/inventory': {
        get: {
          tags: ['Bar Reports'],
          summary: 'Inventory grouped by category for form pre-fill — SALES / MANAGER',
          responses: { 200: { description: 'Object keyed by category, each an array of items' } },
        },
      },
      '/api/bar-reports': {
        get: {
          tags: ['Bar Reports'],
          summary: 'List bar stock reports — SALES sees own, MANAGER sees all',
          responses: { 200: { description: 'Array of bar reports' } },
        },
        post: {
          tags: ['Bar Reports'],
          summary: 'Submit bar stock control report — SALES',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['lines'],
                  properties: {
                    reportDate: { type: 'string', format: 'date' },
                    damages: { type: 'number', default: 0 },
                    damagesNote: { type: 'string' },
                    credits: { type: 'number', default: 0 },
                    creditsNote: { type: 'string' },
                    lines: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['itemName', 'category', 'unitPrice', 'openingStock', 'addedStock', 'closingStock'],
                        properties: {
                          itemId: { type: 'string', nullable: true },
                          itemName: { type: 'string' },
                          category: { type: 'string' },
                          unitPrice: { type: 'number' },
                          openingStock: { type: 'integer' },
                          addedStock: { type: 'integer' },
                          closingStock: { type: 'integer' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          responses: { 201: { description: 'Report created', content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } } } },
        },
      },
      '/api/bar-reports/{id}': {
        get: {
          tags: ['Bar Reports'],
          summary: 'Get bar report with all lines',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: 'Full report with lines' }, 404: { description: 'Not found' } },
        },
      },
      '/api/bar-reports/{id}/review': {
        patch: {
          tags: ['Bar Reports'],
          summary: 'Mark bar report as reviewed — MANAGER',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            content: {
              'application/json': {
                schema: { type: 'object', properties: { note: { type: 'string' } } },
              },
            },
          },
          responses: { 200: { description: 'Reviewed' }, 404: { description: 'Not found' } },
        },
      },

      // ── DASHBOARD ─────────────────────────────────────────────────────────
      '/api/dashboard': {
        get: {
          tags: ['Dashboard'],
          summary: 'Dashboard stats (content varies by role)',
          responses: { 200: { description: 'Stats, byMethod, recent orders, lowStock' } },
        },
      },

      // ── HEALTH ────────────────────────────────────────────────────────────
      '/api/health': {
        get: {
          tags: ['Health'],
          summary: 'Health check',
          security: [],
          responses: { 200: { description: 'ok: true' } },
        },
      },

      // ── ROOMS ─────────────────────────────────────────────────────────────
      '/api/rooms': {
        get: {
          tags: ['Rooms'],
          summary: 'List all rooms — MANAGER / RECEPTION',
          responses: { 200: { description: 'Array of rooms' } },
        },
        post: {
          tags: ['Rooms'],
          summary: 'Create a room — MANAGER only',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['number'],
                  properties: {
                    number: { type: 'string', example: '101' },
                    type: { type: 'string', example: 'Standard' },
                    capacity: { type: 'integer', default: 1 },
                    pricePerNight: { type: 'number', default: 0 },
                    description: { type: 'string' },
                    facilities: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { 201: { description: 'Room created' }, 409: { description: 'Room number already exists' } },
        },
      },
      '/api/rooms/available': {
        get: {
          tags: ['Rooms'],
          summary: 'Rooms available for a date range — MANAGER / RECEPTION',
          parameters: [
            { name: 'checkIn', in: 'query', required: true, schema: { type: 'string', format: 'date' } },
            { name: 'checkOut', in: 'query', required: true, schema: { type: 'string', format: 'date' } },
          ],
          responses: { 200: { description: 'Array of available rooms' }, 400: { description: 'Missing dates' } },
        },
      },
      '/api/rooms/{id}': {
        patch: {
          tags: ['Rooms'],
          summary: 'Edit room details — MANAGER only',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    number: { type: 'string' }, type: { type: 'string' },
                    capacity: { type: 'integer' }, pricePerNight: { type: 'number' },
                    description: { type: 'string' }, facilities: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { 200: { description: 'Updated' }, 404: { description: 'Not found' } },
        },
        delete: {
          tags: ['Rooms'],
          summary: 'Delete a room — MANAGER only',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: 'Deleted' } },
        },
      },
      '/api/rooms/{id}/status': {
        patch: {
          tags: ['Rooms'],
          summary: 'Set room status manually — MANAGER / RECEPTION',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['status'],
                  properties: {
                    status: { type: 'string', enum: ['AVAILABLE', 'RESERVED', 'OCCUPIED', 'CLEANING', 'MAINTENANCE'] },
                  },
                },
              },
            },
          },
          responses: { 200: { description: 'Updated' }, 400: { description: 'Invalid status' }, 404: { description: 'Not found' } },
        },
      },

      // ── KITCHEN ───────────────────────────────────────────────────────────
      '/api/kitchen/tickets': {
        get: {
          tags: ['Kitchen'],
          summary: 'Active tickets kanban — MANAGER / KITCHEN',
          parameters: [
            { name: 'department', in: 'query', required: false, schema: { type: 'string', enum: ['KITCHEN', 'BAR'] } },
          ],
          responses: { 200: { description: 'Array of tickets with items attached' } },
        },
      },
      '/api/kitchen/tickets/history': {
        get: {
          tags: ['Kitchen'],
          summary: 'Served / cancelled tickets (last 100) — MANAGER / KITCHEN',
          responses: { 200: { description: 'Array of completed tickets' } },
        },
      },
      '/api/kitchen/tickets/{id}/status': {
        patch: {
          tags: ['Kitchen'],
          summary: 'Advance ticket status — MANAGER / KITCHEN',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['status'],
                  properties: {
                    status: { type: 'string', enum: ['ACCEPTED', 'PREPARING', 'READY', 'SERVED', 'CANCELLED'] },
                  },
                },
              },
            },
          },
          responses: { 200: { description: 'Status updated' }, 400: { description: 'Invalid transition' } },
        },
      },
      '/api/kitchen/unavailable': {
        post: {
          tags: ['Kitchen'],
          summary: 'Mark a menu item as unavailable — KITCHEN',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name'],
                  properties: {
                    menuItemId: { type: 'string', nullable: true },
                    name: { type: 'string' },
                    reason: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { 200: { description: 'Marked unavailable' } },
        },
      },
      '/api/kitchen/menu': {
        get: {
          tags: ['Kitchen'],
          summary: 'Kitchen menu items — MANAGER / KITCHEN',
          responses: { 200: { description: 'Array of kitchen menu items' } },
        },
      },

      // ── EXPENSES ──────────────────────────────────────────────────────────
      // RECEPTION/SALES → direct expense (auto APPROVED)
      // KITCHEN/STORE_MANAGER → requisition (PENDING, needs manager approval)
      // MANAGER → sees all, approves/rejects
      '/api/expenses': {
        get: {
          tags: ['Expenses'],
          summary: 'List expenses/requisitions — all staff (non-managers see own only)',
          parameters: [
            { name: 'from',       in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'to',         in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'status',     in: 'query', schema: { type: 'string', enum: ['PENDING', 'APPROVED', 'REJECTED'] } },
            { name: 'department', in: 'query', schema: { type: 'string', enum: ['RECEPTION', 'BAR', 'KITCHEN', 'HOUSEKEEPING'] } },
            { name: 'page',       in: 'query', schema: { type: 'integer', default: 1 } },
            { name: 'limit',      in: 'query', schema: { type: 'integer', default: 20, maximum: 100 } },
          ],
          responses: { 200: { description: '{ data, total, page, limit }' } },
        },
        post: {
          tags: ['Expenses'],
          summary: 'Submit expense or requisition — all staff roles',
          description: 'RECEPTION/SALES: provide amount (auto-approved). KITCHEN/STORE_MANAGER: provide qty + unitPrice (amount = qty × unitPrice, status = PENDING until manager approves).',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['description'],
                  properties: {
                    category: { type: 'string', default: 'GENERAL' },
                    description: { type: 'string' },
                    amount: { type: 'number', minimum: 0.01, description: 'Required for RECEPTION / SALES' },
                    qty: { type: 'integer', minimum: 1, description: 'Required for KITCHEN / STORE_MANAGER requisitions' },
                    unitPrice: { type: 'number', minimum: 0.01, description: 'Required for KITCHEN / STORE_MANAGER — amount = qty × unitPrice' },
                    expenseDate: { type: 'string', format: 'date' },
                    paymentMethod: { type: 'string' },
                    reference: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            201: { description: 'Created — RECEPTION/SALES: status=APPROVED; KITCHEN/STORE_MANAGER: status=PENDING' },
            400: { description: 'Validation error' },
          },
        },
      },
      '/api/expenses/{id}/approve': {
        patch: {
          tags: ['Expenses'],
          summary: 'Approve a pending requisition — MANAGER only',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: 'Approved' }, 404: { description: 'Not found or not pending' } },
        },
      },
      '/api/expenses/{id}/reject': {
        patch: {
          tags: ['Expenses'],
          summary: 'Reject a pending requisition — MANAGER only',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['reason'],
                  properties: { reason: { type: 'string' } },
                },
              },
            },
          },
          responses: { 200: { description: 'Rejected' }, 400: { description: 'Reason required' }, 404: { description: 'Not found or not pending' } },
        },
      },
      '/api/expenses/{id}': {
        delete: {
          tags: ['Expenses'],
          summary: 'Delete an expense/requisition — MANAGER only',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: 'Deleted' }, 404: { description: 'Not found' } },
        },
      },

      // ── FINANCIAL REPORTS ─────────────────────────────────────────────────
      '/api/financial-reports/summary': {
        get: {
          tags: ['Financial Reports'],
          summary: 'Revenue, expenses and profit summary — MANAGER only',
          parameters: [
            { name: 'from', in: 'query', required: true, schema: { type: 'string', format: 'date' } },
            { name: 'to', in: 'query', required: true, schema: { type: 'string', format: 'date' } },
          ],
          responses: {
            200: {
              description: 'Summary totals',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      salesRevenue: { type: 'number' }, salesCount: { type: 'integer' },
                      bookingRevenue: { type: 'number' }, totalRevenue: { type: 'number' },
                      totalExpenses: { type: 'number' }, grossProfit: { type: 'number' },
                    },
                  },
                },
              },
            },
            400: { description: 'from and to are required' },
          },
        },
      },
      '/api/financial-reports/daily': {
        get: {
          tags: ['Financial Reports'],
          summary: 'Daily revenue and expense breakdown — MANAGER only',
          parameters: [
            { name: 'from', in: 'query', required: true, schema: { type: 'string', format: 'date' } },
            { name: 'to', in: 'query', required: true, schema: { type: 'string', format: 'date' } },
          ],
          responses: { 200: { description: '{ orders: [...], expenses: [...] }' }, 400: { description: 'from and to are required' } },
        },
      },
      '/api/financial-reports/payments': {
        get: {
          tags: ['Financial Reports'],
          summary: 'Payment reconciliation by method + outstanding — MANAGER only',
          parameters: [
            { name: 'from', in: 'query', required: true, schema: { type: 'string', format: 'date' } },
            { name: 'to', in: 'query', required: true, schema: { type: 'string', format: 'date' } },
          ],
          responses: { 200: { description: '{ byMethod: [...], outstanding: { count, outstanding } }' } },
        },
      },
      '/api/financial-reports/stock-movements': {
        get: {
          tags: ['Financial Reports'],
          summary: 'Stock movement report — MANAGER only',
          parameters: [
            { name: 'from',   in: 'query', required: true,  schema: { type: 'string', format: 'date' } },
            { name: 'to',     in: 'query', required: true,  schema: { type: 'string', format: 'date' } },
            { name: 'itemId', in: 'query', required: false, schema: { type: 'string' } },
            { name: 'page',   in: 'query', schema: { type: 'integer', default: 1 } },
            { name: 'limit',  in: 'query', schema: { type: 'integer', default: 20, maximum: 100 } },
          ],
          responses: { 200: { description: '{ data, total, page, limit }' } },
        },
      },
      '/api/financial-reports/expenses': {
        get: {
          tags: ['Financial Reports'],
          summary: 'Expense report with category breakdown — MANAGER only',
          parameters: [
            { name: 'from',  in: 'query', required: true, schema: { type: 'string', format: 'date' } },
            { name: 'to',    in: 'query', required: true, schema: { type: 'string', format: 'date' } },
            { name: 'page',  in: 'query', schema: { type: 'integer', default: 1 } },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 20, maximum: 100 } },
          ],
          responses: { 200: { description: '{ data, total, page, limit, byCategory }' } },
        },
      },
      '/api/financial-reports/occupancy': {
        get: {
          tags: ['Financial Reports'],
          summary: 'Room occupancy report — MANAGER only',
          parameters: [
            { name: 'from', in: 'query', required: true, schema: { type: 'string', format: 'date' } },
            { name: 'to', in: 'query', required: true, schema: { type: 'string', format: 'date' } },
          ],
          responses: { 200: { description: '{ bookings: [...], rooms: { total, occupied, available } }' } },
        },
      },
      '/api/financial-reports/audit': {
        get: {
          tags: ['Financial Reports'],
          summary: 'Audit log viewer — MANAGER only',
          parameters: [
            { name: 'from',   in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'to',     in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'entity', in: 'query', schema: { type: 'string' } },
            { name: 'userId', in: 'query', schema: { type: 'string' } },
            { name: 'page',   in: 'query', schema: { type: 'integer', default: 1 } },
            { name: 'limit',  in: 'query', schema: { type: 'integer', default: 20, maximum: 100 } },
          ],
          responses: { 200: { description: '{ data, total, page, limit }' } },
        },
      },
    },
  },
  apis: [],
};

export const swaggerSpec = swaggerJsdoc(def);
