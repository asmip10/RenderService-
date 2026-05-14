const jsonServer = require('json-server');
const auth = require('json-server-auth');
const jwt = require('jsonwebtoken');
const path = require('path');

const JWT_SECRET = 'json-server-auth-123456';
const PORT = process.env.PORT || 3000;

const app = jsonServer.create();
const router = jsonServer.router(path.join(__dirname, 'db.json'));
app.db = router.db;

app.use(jsonServer.defaults());
app.use(jsonServer.bodyParser);

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

function getUserIdFromToken(req) {
  const h = req.headers.authorization;
  if (!h || !h.startsWith('Bearer ')) return null;
  try { return Number(jwt.verify(h.split(' ')[1], JWT_SECRET).sub); }
  catch { return null; }
}

function requireUserId(req, res) {
  const userId = getUserIdFromToken(req);
  if (!userId) {
    res.status(401).json({ code: 'UNAUTHORIZED', message: 'Token requerido.' });
    return null;
  }
  return userId;
}

function getUserRole(req) {
  const userId = getUserIdFromToken(req);
  if (!userId) return null;
  const user = router.db.get('users').find({ id: userId }).value();
  return user ? user.role : null;
}

function isAgronomist(req) {
  return getUserRole(req) === 'agronomist';
}

function parseId(value) {
  return Number.parseInt(value, 10);
}

function getPlantationStats(plantationId) {
  const zones = router.db.get('zones').filter({ plantationId }).value();
  const devices = router.db.get('devices').filter({ plantationId }).value();
  const healthStatuses = zones.map((z) => z.cropHealthStatus);
  const overallHealth = healthStatuses.includes('critical') ? 'critical'
    : healthStatuses.includes('at_risk') ? 'at_risk'
    : healthStatuses.length > 0 ? 'optimal'
    : null;

  return {
    zonesCount: zones.length,
    devicesCount: devices.length,
    overallHealth,
  };
}

function buildZoneDeviceSummary(zoneId) {
  const device = router.db.get('devices').find({ monitoringZoneId: zoneId }).value();
  if (!device) return null;

  return {
    id: device.id,
    serialNumber: device.serialNumber,
    connectivityStatus: device.connectivityStatus,
    healthStatus: device.healthStatus,
  };
}

function buildDeviceWithRelations(device) {
  const plantation = router.db.get('plantations').find({ id: device.plantationId }).value();
  const zone = router.db.get('zones').find({ id: device.monitoringZoneId }).value();

  return {
    ...device,
    plantationName: plantation ? plantation.name : 'Desconocida',
    zoneName: zone ? zone.name : 'Sin zona',
  };
}

function getSubscription(userId) {
  return router.db.get('subscriptions').find({ userId }).value();
}

function requireActiveSubscription(req, res) {
  const userId = requireUserId(req, res);
  if (!userId) return null;

  const subscription = getSubscription(userId);
  if (!subscription || subscription.status !== 'active') {
    res.status(403).json({
      code: 'SUBSCRIPTION_REQUIRED',
      message: 'Se requiere suscripcion activa para realizar esta operacion.',
    });
    return null;
  }

  return { userId, subscription };
}

function getUserPlantations(userId) {
  return router.db.get('plantations').filter({ userId }).value();
}

function getUserDevices(userId) {
  return router.db.get('devices').filter({ userId }).value();
}

function getUsedHectares(userId) {
  return getUserPlantations(userId).reduce((sum, plantation) => sum + plantation.totalHectares, 0);
}

function getActiveDeviceCount(userId) {
  return getUserDevices(userId).filter((device) => device.activationStatus === 'active').length;
}

function syncSubscriptionUsage(userId) {
  const subscription = getSubscription(userId);
  if (!subscription) return;

  router.db
    .get('subscriptions')
    .find({ userId })
    .assign({
      usedHectares: getUsedHectares(userId),
      usedDevices: getActiveDeviceCount(userId),
    })
    .write();
}

function getPlantationForUser(plantationId, userId) {
  return router.db.get('plantations').find({ id: plantationId, userId }).value();
}

function getZoneForPlantation(zoneId, plantationId) {
  return router.db.get('zones').find({ id: zoneId, plantationId }).value();
}

function getUsedZoneHectares(plantationId, excludedZoneId = null) {
  return router.db
    .get('zones')
    .filter((zone) => zone.plantationId === plantationId && zone.id !== excludedZoneId)
    .value()
    .reduce((sum, zone) => sum + zone.hectares, 0);
}

function getNextId(collectionName) {
  const records = router.db.get(collectionName).value();
  return records.length > 0 ? Math.max(...records.map((record) => record.id)) + 1 : 1;
}

function isValidDeviceSerial(serialNumber) {
  return /^SP-IOT-[A-Z0-9]{4}-[A-Z0-9]{5}$/i.test(serialNumber);
}

function getZoneOccupiedByAnotherDevice(zoneId, currentDeviceId = null) {
  return router.db
    .get('devices')
    .find((device) => device.monitoringZoneId === zoneId && device.activationStatus === 'active' && device.id !== currentDeviceId)
    .value();
}

app.post('/api/v1/plantations', (req, res) => {
  const context = requireActiveSubscription(req, res);
  if (!context) return;

  const { userId, subscription } = context;
  const requestedHectares = Number(req.body.totalHectares);
  const currentHectares = getUsedHectares(userId);

  if (currentHectares + requestedHectares > subscription.maxHectares) {
    return res.status(422).json({
      code: 'PLAN_HECTARE_LIMIT_EXCEEDED',
      message: `Alcanzaste el limite de ${subscription.maxHectares} ha de tu plan ${subscription.planName}. Actualmente usas ${currentHectares} ha. Considera actualizar a un plan con mayor capacidad para registrar nuevas plantaciones.`,
    });
  }

  const now = new Date().toISOString();
  const plantation = {
    id: getNextId('plantations'),
    userId,
    name: req.body.name,
    location: req.body.location,
    totalHectares: requestedHectares,
    soilType: req.body.soilType,
    cropAge: req.body.cropAge,
    phenologicalPhase: req.body.phenologicalPhase,
    latitude: Number(req.body.latitude) || 0,
    longitude: Number(req.body.longitude) || 0,
    createdAt: now,
    updatedAt: now,
  };

  router.db.get('plantations').push(plantation).write();
  syncSubscriptionUsage(userId);
  res.status(201).json(plantation);
});

app.put('/api/v1/plantations/:id', (req, res) => {
  const context = requireActiveSubscription(req, res);
  if (!context) return;

  const { userId, subscription } = context;
  const plantationId = parseId(req.params.id);
  const plantation = getPlantationForUser(plantationId, userId);
  if (!plantation) {
    return res.status(404).json({ code: 'NOT_FOUND', message: 'Plantacion no encontrada.' });
  }

  const nextTotalHectares = req.body.totalHectares !== undefined ? Number(req.body.totalHectares) : plantation.totalHectares;
  const usedByOtherPlantations = getUserPlantations(userId)
    .filter((item) => item.id !== plantationId)
    .reduce((sum, item) => sum + item.totalHectares, 0);
  const zoneHectares = getUsedZoneHectares(plantationId);

  if (usedByOtherPlantations + nextTotalHectares > subscription.maxHectares) {
    return res.status(422).json({
      code: 'PLAN_HECTARE_LIMIT_EXCEEDED',
      message: `Alcanzaste el limite de ${subscription.maxHectares} ha de tu plan ${subscription.planName}.`,
    });
  }

  if (zoneHectares > nextTotalHectares) {
    return res.status(422).json({
      code: 'PLANTATION_HECTARE_CONFLICT',
      message: `La plantacion ya tiene ${zoneHectares} ha asignadas en zonas.`,
    });
  }

  const updates = { updatedAt: new Date().toISOString() };
  const allowed = ['name', 'location', 'soilType', 'cropAge', 'phenologicalPhase'];
  allowed.forEach((field) => {
    if (req.body[field] !== undefined) updates[field] = req.body[field];
  });
  if (req.body.totalHectares !== undefined) updates.totalHectares = nextTotalHectares;
  if (req.body.latitude !== undefined) updates.latitude = Number(req.body.latitude);
  if (req.body.longitude !== undefined) updates.longitude = Number(req.body.longitude);

  router.db.get('plantations').find({ id: plantationId }).assign(updates).write();
  const updated = router.db.get('plantations').find({ id: plantationId }).value();
  syncSubscriptionUsage(userId);
  res.json(updated);
});

app.post('/api/v1/plantations/:plantationId/zones', (req, res) => {
  const context = requireActiveSubscription(req, res);
  if (!context) return;

  const { userId } = context;
  const plantationId = parseId(req.params.plantationId);
  const plantation = getPlantationForUser(plantationId, userId);
  if (!plantation) {
    return res.status(404).json({ code: 'NOT_FOUND', message: 'Plantacion no encontrada.' });
  }

  const existingZones = router.db.get('zones').filter({ plantationId }).value();
  const requestedHectares = Number(req.body.hectares);
  const usedHectares = getUsedZoneHectares(plantationId);
  const normalizedName = String(req.body.name || '').trim().toLowerCase();

  if (usedHectares + requestedHectares > plantation.totalHectares) {
    return res.status(422).json({
      code: 'ZONE_HECTARE_LIMIT_EXCEEDED',
      message: `La plantacion tiene ${plantation.totalHectares} ha. Ya asignadas: ${usedHectares} ha.`,
    });
  }

  if (existingZones.some((zone) => zone.name.trim().toLowerCase() === normalizedName)) {
    return res.status(409).json({
      code: 'ZONE_NAME_DUPLICATE',
      message: 'Ya existe una zona con ese nombre en esta plantacion.',
    });
  }

  const zone = {
    id: getNextId('zones'),
    plantationId,
    name: req.body.name,
    hectares: requestedHectares,
    description: req.body.description || '',
    cropHealthStatus: 'optimal',
    lastReadingAt: null,
    createdAt: new Date().toISOString(),
  };

  router.db.get('zones').push(zone).write();
  res.status(201).json(zone);
});

app.put('/api/v1/plantations/:plantationId/zones/:zoneId', (req, res) => {
  const context = requireActiveSubscription(req, res);
  if (!context) return;

  const { userId } = context;
  const plantationId = parseId(req.params.plantationId);
  const zoneId = parseId(req.params.zoneId);
  const plantation = getPlantationForUser(plantationId, userId);
  if (!plantation) {
    return res.status(404).json({ code: 'NOT_FOUND', message: 'Plantacion no encontrada.' });
  }

  const zone = getZoneForPlantation(zoneId, plantationId);
  if (!zone) {
    return res.status(404).json({ code: 'ZONE_NOT_FOUND', message: 'Zona no encontrada.' });
  }

  const nextHectares = req.body.hectares !== undefined ? Number(req.body.hectares) : zone.hectares;
  const nextName = req.body.name !== undefined ? String(req.body.name).trim() : zone.name;
  const usedHectares = getUsedZoneHectares(plantationId, zoneId);
  const duplicateZone = router.db
    .get('zones')
    .find((item) => item.plantationId === plantationId && item.id !== zoneId && item.name.trim().toLowerCase() === nextName.toLowerCase())
    .value();

  if (usedHectares + nextHectares > plantation.totalHectares) {
    return res.status(422).json({
      code: 'ZONE_HECTARE_LIMIT_EXCEEDED',
      message: `La plantacion tiene ${plantation.totalHectares} ha. Ya asignadas: ${usedHectares} ha.`,
    });
  }

  if (duplicateZone) {
    return res.status(409).json({
      code: 'ZONE_NAME_DUPLICATE',
      message: 'Ya existe una zona con ese nombre en esta plantacion.',
    });
  }

  const updates = {};
  if (req.body.name !== undefined) updates.name = req.body.name;
  if (req.body.hectares !== undefined) updates.hectares = nextHectares;
  if (req.body.description !== undefined) updates.description = req.body.description;

  router.db.get('zones').find({ id: zoneId }).assign(updates).write();
  const updated = router.db.get('zones').find({ id: zoneId }).value();
  res.json(updated);
});

app.get('/api/v1/plantations', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const plantations = isAgronomist(req)
    ? router.db.get('plantations').value()
    : router.db.get('plantations').filter({ userId }).value();
  res.json(
    plantations.map((plantation) => ({
      ...plantation,
      ...getPlantationStats(plantation.id),
    })),
  );
});

app.get('/api/v1/plantations/:id', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const plantationId = parseId(req.params.id);
  const plantation = (isAgronomist(req)
    ? router.db.get('plantations').find({ id: plantationId })
    : router.db.get('plantations').find({ id: plantationId, userId })).value();

  if (!plantation) {
    return res.status(404).json({ code: 'NOT_FOUND', message: 'Plantacion no encontrada.' });
  }

  res.json({
    ...plantation,
    ...getPlantationStats(plantation.id),
  });
});

app.get('/api/v1/plantations/:plantationId/zones', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const plantationId = parseId(req.params.plantationId);
  const plantation = (isAgronomist(req)
    ? router.db.get('plantations').find({ id: plantationId })
    : router.db.get('plantations').find({ id: plantationId, userId })).value();

  if (!plantation) {
    return res.status(404).json({ code: 'NOT_FOUND', message: 'Plantacion no encontrada.' });
  }

  const zones = router.db.get('zones').filter({ plantationId }).value();
  res.json(
    zones.map((zone) => ({
      ...zone,
      device: buildZoneDeviceSummary(zone.id),
    })),
  );
});

app.get('/api/v1/plantations/:plantationId/zones/:zoneId', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const plantationId = parseId(req.params.plantationId);
  const zoneId = parseId(req.params.zoneId);
  const plantation = (isAgronomist(req)
    ? router.db.get('plantations').find({ id: plantationId })
    : router.db.get('plantations').find({ id: plantationId, userId })).value();

  if (!plantation) {
    return res.status(404).json({ code: 'NOT_FOUND', message: 'Plantacion no encontrada.' });
  }

  const zone = router.db.get('zones').find({ id: zoneId, plantationId }).value();
  if (!zone) {
    return res.status(404).json({ code: 'ZONE_NOT_FOUND', message: 'Zona no encontrada.' });
  }

  res.json({
    ...zone,
    device: buildZoneDeviceSummary(zone.id),
  });
});

app.get('/api/v1/devices', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const plantationId = req.query.plantationId ? parseId(req.query.plantationId) : null;
  const status = req.query.status;

  let devices = isAgronomist(req)
    ? router.db.get('devices').value()
    : router.db.get('devices').filter({ userId }).value();
  if (plantationId) {
    devices = devices.filter((device) => device.plantationId === plantationId);
  }
  if (status) {
    devices = devices.filter((device) => device.activationStatus === status);
  }

  res.json(devices.map((device) => buildDeviceWithRelations(device)));
});

app.get('/api/v1/devices/:id', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const deviceId = parseId(req.params.id);
  const device = (isAgronomist(req)
    ? router.db.get('devices').find({ id: deviceId })
    : router.db.get('devices').find({ id: deviceId, userId })).value();
  if (!device) {
    return res.status(404).json({ code: 'NOT_FOUND', message: 'Dispositivo no encontrado.' });
  }

  const detail = buildDeviceWithRelations(device);
  if (detail.connectivityStatus !== 'offline_mode' || !detail.lastSyncAt) {
    return res.json(detail);
  }

  const offlineSince = new Date(detail.lastSyncAt);
  const offlineHoursElapsed = Math.round((((Date.now() - offlineSince.getTime()) / 3600000) * 10)) / 10;

  res.json({
    ...detail,
    offlineSince: detail.lastSyncAt,
    offlineHoursElapsed,
  });
});

app.post('/api/v1/devices', (req, res) => {
  const context = requireActiveSubscription(req, res);
  if (!context) return;

  const { userId, subscription } = context;
  const { serialNumber, plantationId: rawPlantationId, monitoringZoneId: rawZoneId } = req.body;
  const plantationId = Number(rawPlantationId);
  const monitoringZoneId = Number(rawZoneId);

  if (!isValidDeviceSerial(serialNumber)) {
    return res.status(422).json({
      code: 'INVALID_SERIAL_FORMAT',
      message: 'El serial debe seguir el formato SP-IOT-XXXX-XXXXX.',
    });
  }

  if (getActiveDeviceCount(userId) >= subscription.maxDevices) {
    return res.status(422).json({
      code: 'PLAN_DEVICE_LIMIT_EXCEEDED',
      message: `El plan ${subscription.planName} permite maximo ${subscription.maxDevices} dispositivos.`,
    });
  }

  if (router.db.get('devices').find({ serialNumber }).value()) {
    return res.status(409).json({
      code: 'SERIAL_DUPLICATE',
      message: 'Este numero de serie ya esta registrado en el sistema.',
    });
  }

  const plantation = getPlantationForUser(plantationId, userId);
  if (!plantation) {
    return res.status(404).json({ code: 'PLANTATION_NOT_FOUND', message: 'Plantacion no encontrada.' });
  }

  const zone = getZoneForPlantation(monitoringZoneId, plantationId);
  if (!zone) {
    return res.status(422).json({
      code: 'ZONE_NOT_IN_PLANTATION',
      message: 'La zona no pertenece a esta plantacion.',
    });
  }

  if (getZoneOccupiedByAnotherDevice(monitoringZoneId)) {
    return res.status(409).json({
      code: 'ZONE_ALREADY_HAS_DEVICE',
      message: 'Esta zona ya tiene un dispositivo activo asignado.',
    });
  }

  const device = {
    id: getNextId('devices'),
    userId,
    serialNumber,
    plantationId,
    monitoringZoneId,
    activationStatus: 'active',
    connectivityStatus: 'disconnected',
    healthStatus: 'healthy',
    samplingIntervalMinutes: 15,
    transmissionMode: 'realtime',
    retryPolicy: 'exponential_backoff',
    maxOfflineStorageHours: 72,
    lastSyncAt: null,
    createdAt: new Date().toISOString(),
  };

  router.db.get('devices').push(device).write();
  syncSubscriptionUsage(userId);
  res.status(201).json(device);
});

app.put('/api/v1/devices/:id/configuration', (req, res) => {
  const context = requireActiveSubscription(req, res);
  if (!context) return;

  const { userId } = context;
  const deviceId = parseId(req.params.id);
  const device = router.db.get('devices').find({ id: deviceId, userId }).value();
  if (!device) {
    return res.status(404).json({ code: 'NOT_FOUND', message: 'Dispositivo no encontrado.' });
  }

  if (device.activationStatus !== 'active') {
    return res.status(422).json({
      code: 'DEVICE_INACTIVE',
      message: 'No se puede configurar un dispositivo inactivo.',
    });
  }

  const updates = {};
  if (req.body.samplingIntervalMinutes !== undefined) {
    const interval = Number(req.body.samplingIntervalMinutes);
    if (interval < 5 || interval > 120) {
      return res.status(422).json({
        code: 'INVALID_INTERVAL',
        message: 'El intervalo debe ser entre 5 y 120 minutos.',
      });
    }
    updates.samplingIntervalMinutes = interval;
  }

  if (req.body.transmissionMode !== undefined) {
    if (!['realtime', 'batch'].includes(req.body.transmissionMode)) {
      return res.status(422).json({
        code: 'INVALID_MODE',
        message: 'El modo debe ser realtime o batch.',
      });
    }
    updates.transmissionMode = req.body.transmissionMode;
  }

  router.db.get('devices').find({ id: deviceId }).assign(updates).write();
  res.json(router.db.get('devices').find({ id: deviceId }).value());
});

app.put('/api/v1/devices/:id/deactivate', (req, res) => {
  const context = requireActiveSubscription(req, res);
  if (!context) return;

  const { userId } = context;
  const deviceId = parseId(req.params.id);
  const device = router.db.get('devices').find({ id: deviceId, userId }).value();
  if (!device) {
    return res.status(404).json({ code: 'NOT_FOUND', message: 'Dispositivo no encontrado.' });
  }

  router.db.get('devices').find({ id: deviceId }).assign({
    activationStatus: 'inactive',
    connectivityStatus: 'disconnected',
  }).write();
  syncSubscriptionUsage(userId);

  res.json({
    id: device.id,
    activationStatus: 'inactive',
    connectivityStatus: 'disconnected',
    deactivatedAt: new Date().toISOString(),
    message: 'El dispositivo dejara de transmitir lecturas. Los datos historicos se conservan.',
  });
});

app.put('/api/v1/devices/:id/activate', (req, res) => {
  const context = requireActiveSubscription(req, res);
  if (!context) return;

  const { userId, subscription } = context;
  const deviceId = parseId(req.params.id);
  const device = router.db.get('devices').find({ id: deviceId, userId }).value();
  if (!device) {
    return res.status(404).json({ code: 'NOT_FOUND', message: 'Dispositivo no encontrado.' });
  }

  const activeDeviceCount = getActiveDeviceCount(userId);
  if (device.activationStatus !== 'active' && activeDeviceCount >= subscription.maxDevices) {
    return res.status(422).json({
      code: 'PLAN_DEVICE_LIMIT_EXCEEDED',
      message: `El plan ${subscription.planName} permite maximo ${subscription.maxDevices} dispositivos.`,
    });
  }

  const occupiedByAnother = getZoneOccupiedByAnotherDevice(device.monitoringZoneId, device.id);
  if (occupiedByAnother) {
    return res.status(409).json({
      code: 'ZONE_ALREADY_HAS_DEVICE',
      message: 'Esta zona ya tiene un dispositivo activo asignado.',
    });
  }

  router.db.get('devices').find({ id: deviceId }).assign({
    activationStatus: 'active',
    connectivityStatus: 'disconnected',
  }).write();
  syncSubscriptionUsage(userId);

  res.json({
    id: device.id,
    activationStatus: 'active',
    connectivityStatus: 'disconnected',
    activatedAt: new Date().toISOString(),
  });
});

app.put('/api/v1/devices/:id/zone', (req, res) => {
  const context = requireActiveSubscription(req, res);
  if (!context) return;

  const { userId } = context;
  const deviceId = parseId(req.params.id);
  const nextZoneId = Number(req.body.monitoringZoneId);
  const device = router.db.get('devices').find({ id: deviceId, userId }).value();
  if (!device) {
    return res.status(404).json({ code: 'NOT_FOUND', message: 'Dispositivo no encontrado.' });
  }

  const zone = getZoneForPlantation(nextZoneId, device.plantationId);
  if (!zone) {
    return res.status(422).json({
      code: 'ZONE_NOT_IN_PLANTATION',
      message: 'La zona no pertenece a la plantacion del dispositivo.',
    });
  }

  const occupiedByAnother = getZoneOccupiedByAnotherDevice(nextZoneId, device.id);
  if (occupiedByAnother) {
    return res.status(409).json({
      code: 'ZONE_ALREADY_HAS_DEVICE',
      message: 'Esta zona ya tiene un dispositivo activo asignado.',
    });
  }

  router.db.get('devices').find({ id: deviceId }).assign({ monitoringZoneId: nextZoneId }).write();
  res.json({
    id: device.id,
    monitoringZoneId: nextZoneId,
    zoneName: zone.name,
    updatedAt: new Date().toISOString(),
  });
});

app.post('/api/v1/auth/recover-password', (req, res) => {
  res.json({ message: 'Se envio un enlace de recuperacion al correo registrado.' });
});

app.post('/api/v1/auth/reset-password', (req, res) => {
  if (!req.body.token || !req.body.newPassword) {
    return res.status(400).json({ code: 'INVALID_REQUEST', message: 'Se requiere token y newPassword.' });
  }
  res.json({ message: 'Contrasena actualizada exitosamente.' });
});

app.get('/api/v1/users/me', (req, res) => {
  const userId = getUserIdFromToken(req);
  if (!userId) return res.status(401).json({ code: 'UNAUTHORIZED', message: 'Token de autenticacion requerido.' });
  const user = router.db.get('users').find({ id: userId }).value();
  if (!user) return res.status(404).json({ code: 'USER_NOT_FOUND', message: 'Usuario no encontrado.' });
  const subscription = router.db.get('subscriptions').find({ userId }).value();
  const { password, ...safeUser } = user;
  res.json({
    ...safeUser,
    subscription: subscription
      ? { planName: subscription.planName, status: subscription.status, endDate: subscription.endDate }
      : null
  });
});

app.put('/api/v1/users/me', (req, res) => {
  const userId = getUserIdFromToken(req);
  if (!userId) return res.status(401).json({ code: 'UNAUTHORIZED', message: 'Token requerido.' });
  const user = router.db.get('users').find({ id: userId }).value();
  if (!user) return res.status(404).json({ code: 'USER_NOT_FOUND', message: 'Usuario no encontrado.' });
  const allowed = ['fullName', 'phone', 'region', 'city', 'avatarUrl'];
  const updates = {};
  allowed.forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });
  router.db.get('users').find({ id: userId }).assign(updates).write();
  const updated = router.db.get('users').find({ id: userId }).value();
  const { password: pw, ...safe } = updated;
  res.json(safe);
});

app.get('/api/v1/subscriptions/plans', (req, res) => {
  const userRole = getUserRole(req);
  let plans = router.db.get('subscription-plans').value();

  if (userRole === 'agronomist') {
    plans = plans.filter((plan) => plan.segment === 'agronomist');
  } else if (userRole === 'palm_grower') {
    plans = plans.filter((plan) => !plan.segment || plan.segment === 'palm_grower');
  }

  res.json(plans);
});

app.get('/api/v1/subscriptions/me', (req, res) => {
  const userId = getUserIdFromToken(req);
  if (!userId) return res.status(401).json({ code: 'UNAUTHORIZED', message: 'Token requerido.' });
  const sub = router.db.get('subscriptions').find({ userId }).value();
  if (!sub) return res.status(404).json({ code: 'NO_SUBSCRIPTION', message: 'No tienes suscripcion activa.' });
  res.json(sub);
});

app.post('/api/v1/subscriptions', (req, res) => {
  const userId = getUserIdFromToken(req);
  if (!userId) return res.status(401).json({ code: 'UNAUTHORIZED', message: 'Token requerido.' });
  const existing = router.db.get('subscriptions').find({ userId }).value();
  if (existing) return res.status(409).json({ code: 'SUBSCRIPTION_EXISTS', message: 'Ya tienes una suscripcion activa.' });
  const plan = router.db.get('subscription-plans').find({ id: req.body.planId }).value();
  if (!plan) return res.status(404).json({ code: 'PLAN_NOT_FOUND', message: 'Plan no encontrado.' });
  const now = new Date();
  const endDate = new Date(now);
  endDate.setFullYear(endDate.getFullYear() + 1);
  const isAgroPlan = plan.segment === 'agronomist';
  const newSub = {
    id: 'sub-' + Date.now(), userId, planId: plan.id, planName: plan.name,
    status: 'active',
    segment: plan.segment || 'palm_grower',
    maxHectares: plan.maxHectares || 0,
    maxDevices: plan.maxDevices || 0,
    usedHectares: 0,
    usedDevices: 0,
    maxGrowers: plan.maxGrowers || 0,
    usedGrowers: 0,
    maxReports: plan.maxReports || 0,
    usedReports: 0,
    startDate: now.toISOString(), endDate: endDate.toISOString(),
    autoRenew: true, paymentMethod: req.body.paymentMethod || 'pending', daysRemaining: 365
  };
  router.db.get('subscriptions').push(newSub).write();
  router.db.get('users').find({ id: userId }).assign({ subscriptionId: newSub.id }).write();
  res.status(201).json(newSub);
});

app.put('/api/v1/subscriptions/me/renew', (req, res) => {
  const userId = getUserIdFromToken(req);
  if (!userId) return res.status(401).json({ code: 'UNAUTHORIZED', message: 'Token requerido.' });
  const sub = router.db.get('subscriptions').find({ userId }).value();
  if (!sub) return res.status(404).json({ code: 'NO_SUBSCRIPTION', message: 'Sin suscripcion.' });
  const newEnd = new Date(sub.endDate);
  newEnd.setFullYear(newEnd.getFullYear() + 1);
  router.db.get('subscriptions').find({ userId }).assign({ autoRenew: true, endDate: newEnd.toISOString() }).write();
  res.json({ id: sub.id, status: 'active', autoRenew: true, endDate: newEnd.toISOString(), message: 'Suscripcion renovada por un periodo adicional.' });
});

app.put('/api/v1/subscriptions/me/cancel', (req, res) => {
  const userId = getUserIdFromToken(req);
  if (!userId) return res.status(401).json({ code: 'UNAUTHORIZED', message: 'Token requerido.' });
  const sub = router.db.get('subscriptions').find({ userId }).value();
  if (!sub) return res.status(404).json({ code: 'NO_SUBSCRIPTION', message: 'Sin suscripcion.' });
  router.db.get('subscriptions').find({ userId }).assign({ autoRenew: false }).write();
  res.json({ id: sub.id, status: 'active', autoRenew: false, endDate: sub.endDate, message: 'La renovacion automatica fue desactivada. Tu acceso continuara hasta la fecha de vencimiento.' });
});

app.put('/api/v1/subscriptions/me/upgrade', (req, res) => {
  const userId = getUserIdFromToken(req);
  if (!userId) return res.status(401).json({ code: 'UNAUTHORIZED', message: 'Token requerido.' });

  const sub = router.db.get('subscriptions').find({ userId }).value();
  if (!sub) return res.status(404).json({ code: 'NO_SUBSCRIPTION', message: 'No tienes suscripcion activa.' });

  const plan = router.db.get('subscription-plans').find({ id: req.body.planId }).value();
  if (!plan) return res.status(404).json({ code: 'PLAN_NOT_FOUND', message: 'Plan no encontrado.' });

  if (plan.id === sub.planId) {
    return res.status(422).json({ code: 'SAME_PLAN', message: 'Ya tienes este plan activo.' });
  }

  const updates = {
    planId: plan.id,
    planName: plan.name,
    segment: plan.segment || 'palm_grower',
    maxHectares: plan.maxHectares || 0,
    maxDevices: plan.maxDevices || 0,
    maxGrowers: plan.maxGrowers || 0,
    maxReports: plan.maxReports || 0,
  };

  router.db.get('subscriptions').find({ userId }).assign(updates).write();
  const updated = router.db.get('subscriptions').find({ userId }).value();
  res.json(updated);
});

// ═══════════════════════════════════════
//  ALERTAS (BC-03) — EP-04
// ═══════════════════════════════════════

app.get('/api/v1/alerts/count', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const active = isAgronomist(req)
    ? router.db.get('alerts').filter({ status: 'active' }).value()
    : router.db.get('alerts').filter({ userId, status: 'active' }).value();

  res.json({
    total: active.length,
    critical: active.filter((alert) => alert.alertLevel === 'critical').length,
    warning: active.filter((alert) => alert.alertLevel === 'warning').length,
    informative: active.filter((alert) => alert.alertLevel === 'informative').length,
    unacknowledged: active.filter((alert) => !alert.acknowledged).length,
  });
});

app.get('/api/v1/alerts', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  let alerts = isAgronomist(req)
    ? router.db.get('alerts').value()
    : router.db.get('alerts').filter({ userId }).value();

  if (req.query.status) {
    alerts = alerts.filter((alert) => alert.status === req.query.status);
  }
  if (req.query.plantationId) {
    alerts = alerts.filter((alert) => alert.plantationId === parseId(req.query.plantationId));
  }
  if (req.query.level) {
    alerts = alerts.filter((alert) => alert.alertLevel === req.query.level);
  }

  const levelOrder = { critical: 0, warning: 1, informative: 2 };
  alerts.sort((a, b) => {
    const levelDiff = levelOrder[a.alertLevel] - levelOrder[b.alertLevel];
    if (levelDiff !== 0) return levelDiff;
    return new Date(b.createdAt) - new Date(a.createdAt);
  });

  const page = parseInt(req.query.page, 10) || 1;
  const size = parseInt(req.query.size, 10) || 20;
  const start = (page - 1) * size;
  const paged = alerts.slice(start, start + size);

  res.json({
    totalElements: alerts.length,
    totalPages: Math.ceil(alerts.length / size),
    page,
    alerts: paged,
  });
});

app.get('/api/v1/alerts/:id', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const alert = (isAgronomist(req)
    ? router.db.get('alerts').find({ id: parseId(req.params.id) })
    : router.db.get('alerts').find({ id: parseId(req.params.id), userId })).value();
  if (!alert) return res.status(404).json({ code: 'ALERT_NOT_FOUND', message: 'Alerta no encontrada.' });

  res.json(alert);
});

app.put('/api/v1/alerts/:id/acknowledge', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const alert = router.db.get('alerts').find({ id: parseId(req.params.id), userId }).value();
  if (!alert) return res.status(404).json({ code: 'ALERT_NOT_FOUND', message: 'Alerta no encontrada.' });

  if (alert.acknowledged) {
    return res.status(422).json({ code: 'ALREADY_ACKNOWLEDGED', message: 'Esta alerta ya fue confirmada.' });
  }

  const now = new Date().toISOString();
  router.db.get('alerts').find({ id: parseId(req.params.id) }).assign({ acknowledged: true, acknowledgedAt: now }).write();

  res.json({ id: alert.id, acknowledged: true, acknowledgedAt: now });
});

// ═══════════════════════════════════════
//  NOTIFICACIONES (BC-03) — US-18
// ═══════════════════════════════════════

app.get('/api/v1/notifications/count', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const unreadCount = isAgronomist(req)
    ? router.db.get('notifications').filter({ read: false }).value().length
    : router.db.get('notifications').filter({ userId, read: false }).value().length;
  res.json({ unreadCount });
});

app.get('/api/v1/notifications', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  let notifications = isAgronomist(req)
    ? router.db.get('notifications').value()
    : router.db.get('notifications').filter({ userId }).value();

  if (req.query.read !== undefined) {
    const isRead = req.query.read === 'true';
    notifications = notifications.filter((notification) => notification.read === isRead);
  }

  notifications.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  const page = parseInt(req.query.page, 10) || 1;
  const size = parseInt(req.query.size, 10) || 20;
  const start = (page - 1) * size;
  const paged = notifications.slice(start, start + size);

  const allUserNotifications = isAgronomist(req)
    ? router.db.get('notifications').value()
    : router.db.get('notifications').filter({ userId }).value();
  const unreadCount = allUserNotifications.filter((notification) => !notification.read).length;

  res.json({ totalElements: notifications.length, unreadCount, notifications: paged });
});

app.put('/api/v1/notifications/:id/read', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const notification = (isAgronomist(req)
    ? router.db.get('notifications').find({ id: parseId(req.params.id) })
    : router.db.get('notifications').find({ id: parseId(req.params.id), userId })).value();
  if (!notification) return res.status(404).json({ code: 'NOT_FOUND', message: 'Notificacion no encontrada.' });

  const now = new Date().toISOString();
  router.db.get('notifications').find({ id: parseId(req.params.id) }).assign({ read: true, readAt: now }).write();

  res.json({ id: notification.id, read: true, readAt: now });
});

app.put('/api/v1/notifications/read-all', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const now = new Date().toISOString();
  const unread = isAgronomist(req)
    ? router.db.get('notifications').filter({ read: false }).value()
    : router.db.get('notifications').filter({ userId, read: false }).value();

  unread.forEach((notification) => {
    router.db.get('notifications').find({ id: notification.id }).assign({ read: true, readAt: now }).write();
  });

  res.json({ updatedCount: unread.length, message: 'Todas las notificaciones marcadas como leidas.' });
});

// ═══════════════════════════════════════
//  LECTURAS DE SENSORES (BC-02)
// ═══════════════════════════════════════

app.get('/api/v1/readings', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  let readings = isAgronomist(req)
    ? router.db.get('sensor-readings').value()
    : router.db.get('sensor-readings').filter({ userId }).value();

  if (req.query.deviceId) {
    readings = readings.filter((r) => r.deviceId === parseId(req.query.deviceId));
  }
  if (req.query.plantationId) {
    readings = readings.filter((r) => r.plantationId === parseId(req.query.plantationId));
  }
  if (req.query.monitoringZoneId) {
    readings = readings.filter((r) => r.monitoringZoneId === parseId(req.query.monitoringZoneId));
  }
  if (req.query.variableType) {
    readings = readings.filter((r) => r.variableType === req.query.variableType);
  }
  if (req.query.from) {
    const from = new Date(req.query.from).getTime();
    readings = readings.filter((r) => new Date(r.recordedAt).getTime() >= from);
  }
  if (req.query.to) {
    const to = new Date(req.query.to).getTime();
    readings = readings.filter((r) => new Date(r.recordedAt).getTime() <= to);
  }

  readings.sort((a, b) => new Date(b.recordedAt) - new Date(a.recordedAt));

  const page = parseInt(req.query.page, 10) || 1;
  const size = parseInt(req.query.size, 10) || 50;
  const start = (page - 1) * size;
  const paged = readings.slice(start, start + size);

  const enriched = paged.map((reading) => {
    const device = router.db.get('devices').find({ id: reading.deviceId }).value();
    const plantation = router.db.get('plantations').find({ id: reading.plantationId }).value();
    return {
      ...reading,
      deviceSerial: device ? device.serialNumber : '',
      plantationName: plantation ? plantation.name : '',
    };
  });

  res.json({
    totalElements: readings.length,
    totalPages: Math.ceil(readings.length / size),
    page,
    size,
    readings: enriched,
  });
});

// ═══════════════════════════════════════
//  RECOMENDACIONES (BC-04)
// ═══════════════════════════════════════

app.get('/api/v1/recommendations', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  let recommendations = isAgronomist(req)
    ? router.db.get('recommendations').value()
    : router.db.get('recommendations').filter({ userId }).value();

  if (req.query.status) {
    recommendations = recommendations.filter((r) => r.status === req.query.status);
  }
  if (req.query.plantationId) {
    recommendations = recommendations.filter((r) => r.plantationId === parseId(req.query.plantationId));
  }

  const priorityOrder = { critical: 0, high: 1, medium: 2, low: 3 };
  recommendations.sort((a, b) => {
    const pa = priorityOrder[a.priority] ?? 99;
    const pb = priorityOrder[b.priority] ?? 99;
    if (pa !== pb) return pa - pb;
    return new Date(b.createdAt) - new Date(a.createdAt);
  });

  const page = parseInt(req.query.page, 10) || 1;
  const size = parseInt(req.query.size, 10) || 20;
  const start = (page - 1) * size;
  const paged = recommendations.slice(start, start + size);

  res.json({
    totalElements: recommendations.length,
    totalPages: Math.ceil(recommendations.length / size),
    page,
    recommendations: paged,
  });
});

app.post('/api/v1/recommendations', (req, res) => {
  if (!isAgronomist(req)) {
    return res.status(403).json({ code: 'FORBIDDEN', message: 'Solo el agronomo puede crear recomendaciones.' });
  }

  const { plantationId, monitoringZoneId, alertId, title, description, recommendedAction, priority, generatedBy } = req.body;

  const plantation = router.db.get('plantations').find({ id: Number(plantationId) }).value();
  if (!plantation) {
    return res.status(404).json({ code: 'PLANTATION_NOT_FOUND', message: 'Plantacion no encontrada.' });
  }

  const zone = router.db.get('zones').find({ id: Number(monitoringZoneId), plantationId: Number(plantationId) }).value();
  if (!zone) {
    return res.status(422).json({ code: 'ZONE_NOT_IN_PLANTATION', message: 'La zona no pertenece a esta plantacion.' });
  }

  let alertTitle = null;
  if (alertId) {
    const alert = router.db.get('alerts').find({ id: Number(alertId) }).value();
    if (!alert) {
      return res.status(404).json({ code: 'ALERT_NOT_FOUND', message: 'Alerta no encontrada.' });
    }
    alertTitle = alert.title;
  }

  const now = new Date().toISOString();
  const recommendation = {
    id: getNextId('recommendations'),
    userId: plantation.userId,
    plantationId: Number(plantationId),
    plantationName: plantation.name,
    monitoringZoneId: Number(monitoringZoneId),
    zoneName: zone.name,
    alertId: alertId ? Number(alertId) : null,
    alertTitle,
    title,
    description,
    recommendedAction,
    priority: priority || 'medium',
    status: 'pending_review',
    generatedBy: generatedBy || 'manual',
    reviewedByAgronomistId: null,
    reviewedByAgronomistName: null,
    publishedAt: null,
    createdAt: now,
    updatedAt: now,
  };

  router.db.get('recommendations').push(recommendation).write();
  res.status(201).json(recommendation);
});

app.put('/api/v1/recommendations/:id/approve', (req, res) => {
  if (!isAgronomist(req)) {
    return res.status(403).json({ code: 'FORBIDDEN', message: 'Solo el agronomo puede aprobar recomendaciones.' });
  }

  const recommendation = router.db.get('recommendations').find({ id: parseId(req.params.id) }).value();
  if (!recommendation) {
    return res.status(404).json({ code: 'RECOMMENDATION_NOT_FOUND', message: 'Recomendacion no encontrada.' });
  }

  if (recommendation.status !== 'pending_review') {
    return res.status(422).json({ code: 'RECOMMENDATION_NOT_PENDING', message: 'Solo se pueden aprobar recomendaciones pendientes de revision.' });
  }

  const agronomistUser = router.db.get('users').find({ id: getUserIdFromToken(req) }).value();

  const now = new Date().toISOString();
  router.db.get('recommendations').find({ id: parseId(req.params.id) }).assign({
    status: 'approved',
    reviewedByAgronomistId: agronomistUser?.id ?? null,
    reviewedByAgronomistName: agronomistUser?.fullName ?? null,
    updatedAt: now,
  }).write();

  res.json(router.db.get('recommendations').find({ id: parseId(req.params.id) }).value());
});

app.put('/api/v1/recommendations/:id/publish', (req, res) => {
  if (!isAgronomist(req)) {
    return res.status(403).json({ code: 'FORBIDDEN', message: 'Solo el agronomo puede publicar recomendaciones.' });
  }

  const recommendation = router.db.get('recommendations').find({ id: parseId(req.params.id) }).value();
  if (!recommendation) {
    return res.status(404).json({ code: 'RECOMMENDATION_NOT_FOUND', message: 'Recomendacion no encontrada.' });
  }

  if (recommendation.status !== 'approved') {
    return res.status(422).json({ code: 'RECOMMENDATION_NOT_APPROVED', message: 'Solo se pueden publicar recomendaciones aprobadas.' });
  }

  const now = new Date().toISOString();
  router.db.get('recommendations').find({ id: parseId(req.params.id) }).assign({
    status: 'published',
    publishedAt: now,
    updatedAt: now,
  }).write();

  res.json(router.db.get('recommendations').find({ id: parseId(req.params.id) }).value());
});

app.get('/api/v1/recommendations/:id', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const recommendation = (isAgronomist(req)
    ? router.db.get('recommendations').find({ id: parseId(req.params.id) })
    : router.db.get('recommendations').find({ id: parseId(req.params.id), userId })).value();

  if (!recommendation) {
    return res.status(404).json({ code: 'RECOMMENDATION_NOT_FOUND', message: 'Recomendacion no encontrada.' });
  }

  res.json(recommendation);
});

// ═══════════════════════════════════════
//  REPORTES (BC-06) — solo lectura para productor
// ═══════════════════════════════════════

app.get('/api/v1/reports', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  let reports = isAgronomist(req)
    ? router.db.get('reports').value()
    : router.db.get('reports').filter({ userId }).value();

  if (req.query.status) {
    reports = reports.filter((r) => r.status === req.query.status);
  }
  if (req.query.plantationId) {
    reports = reports.filter((r) => r.plantationId === parseId(req.query.plantationId));
  }

  reports.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  const page = parseInt(req.query.page, 10) || 1;
  const size = parseInt(req.query.size, 10) || 20;
  const start = (page - 1) * size;
  const paged = reports.slice(start, start + size);

  res.json({
    totalElements: reports.length,
    totalPages: Math.ceil(reports.length / size),
    page,
    reports: paged,
  });
});

app.post('/api/v1/reports/generate-draft', (req, res) => {
  if (!isAgronomist(req)) {
    return res.status(403).json({ code: 'FORBIDDEN', message: 'Solo el agronomo puede generar reportes.' });
  }

  const plantationId = Number(req.body.plantationId);
  const plantation = router.db.get('plantations').find({ id: plantationId }).value();
  if (!plantation) {
    return res.status(404).json({ code: 'PLANTATION_NOT_FOUND', message: 'Plantacion no encontrada.' });
  }

  const agronomistUser = router.db.get('users').find({ id: getUserIdFromToken(req) }).value();

  const zones = router.db.get('zones').filter({ plantationId }).value();
  const activeAlerts = router.db.get('alerts').filter({ plantationId, status: 'active' }).value();
  const publishedRecs = router.db.get('recommendations').filter({ plantationId, status: 'published' }).value();
  const readings = router.db.get('sensor-readings').filter({ plantationId }).value();

  const now = new Date();
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 3600 * 1000);
  const recentReadings = readings.filter((r) => new Date(r.recordedAt) >= thirtyDaysAgo);

  const avgTemps = recentReadings.filter((r) => r.variableType === 'temperature');
  const avgHum = recentReadings.filter((r) => r.variableType === 'soil_humidity');
  const avgPh = recentReadings.filter((r) => r.variableType === 'soil_ph');

  const healthStatuses = zones.map((z) => z.cropHealthStatus);
  const overall = healthStatuses.includes('critical') ? 'critical' : healthStatuses.includes('at_risk') ? 'at_risk' : 'optimal';

  const summary = zones.some((z) => z.cropHealthStatus === 'critical')
    ? `Estado critico detectado en ${zones.filter((z) => z.cropHealthStatus === 'critical').map((z) => z.name).join(', ')}. `
    : zones.some((z) => z.cropHealthStatus === 'at_risk')
      ? `Atencion requerida en zonas con riesgo. `
      : 'Todas las zonas en estado optimo. ';
  const summaryText = summary + `${activeAlerts.length} alertas activas. ${publishedRecs.length} recomendaciones publicadas.`;

  const report = {
    id: getNextId('reports'),
    userId: plantation.userId,
    agronomistId: agronomistUser?.id ?? null,
    agronomistName: agronomistUser?.fullName ?? null,
    plantationId,
    plantationName: plantation.name,
    title: `Reporte tecnico — ${plantation.name}, ${now.toLocaleString('es-PE', { month: 'long', year: 'numeric' })}`,
    summary: summaryText,
    sections: {
      cropHealth: {
        overall,
        byZone: zones.map((z) => ({ zoneName: z.name, status: z.cropHealthStatus, hectares: z.hectares })),
      },
      activeAlerts: activeAlerts.map((a) => ({ id: a.id, title: a.title, level: a.alertLevel, zoneName: a.zoneName })),
      recommendations: publishedRecs.map((r) => ({ id: r.id, title: r.title, priority: r.priority })),
      sensorSummary: {
        avgTemperature: avgTemps.length ? Math.round((avgTemps.reduce((s, r) => s + r.value, 0) / avgTemps.length) * 10) / 10 : null,
        avgHumidity: avgHum.length ? Math.round((avgHum.reduce((s, r) => s + r.value, 0) / avgHum.length) * 10) / 10 : null,
        avgPh: avgPh.length ? Math.round((avgPh.reduce((s, r) => s + r.value, 0) / avgPh.length) * 10) / 10 : null,
      },
    },
    status: 'draft',
    publishedAt: null,
    createdAt: now.toISOString(),
  };

  router.db.get('reports').push(report).write();
  res.status(201).json(report);
});

app.put('/api/v1/reports/:id/publish', (req, res) => {
  if (!isAgronomist(req)) {
    return res.status(403).json({ code: 'FORBIDDEN', message: 'Solo el agronomo puede publicar reportes.' });
  }

  const report = router.db.get('reports').find({ id: parseId(req.params.id) }).value();
  if (!report) {
    return res.status(404).json({ code: 'REPORT_NOT_FOUND', message: 'Reporte no encontrado.' });
  }

  if (report.status !== 'draft') {
    return res.status(422).json({ code: 'REPORT_NOT_DRAFT', message: 'Solo se pueden publicar reportes en borrador.' });
  }

  const now = new Date().toISOString();
  router.db.get('reports').find({ id: parseId(req.params.id) }).assign({ status: 'published', publishedAt: now }).write();

  res.json(router.db.get('reports').find({ id: parseId(req.params.id) }).value());
});

app.get('/api/v1/reports/:id', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const report = (isAgronomist(req)
    ? router.db.get('reports').find({ id: parseId(req.params.id) })
    : router.db.get('reports').find({ id: parseId(req.params.id), userId })).value();

  if (!report) {
    return res.status(404).json({ code: 'REPORT_NOT_FOUND', message: 'Reporte no encontrado.' });
  }

  res.json(report);
});

// ═══════════════════════════════════════
//  INSPECCIONES E INTERVENCIONES (BC-06)
// ═══════════════════════════════════════

app.get('/api/v1/inspections', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  let inspections = isAgronomist(req)
    ? router.db.get('field-inspections').value()
    : router.db.get('field-inspections').filter({ userId }).value();

  if (req.query.plantationId) {
    inspections = inspections.filter((i) => i.plantationId === parseId(req.query.plantationId));
  }

  inspections.sort((a, b) => new Date(b.inspectionDate) - new Date(a.inspectionDate));

  const page = parseInt(req.query.page, 10) || 1;
  const size = parseInt(req.query.size, 10) || 20;
  const start = (page - 1) * size;
  const paged = inspections.slice(start, start + size);

  res.json({
    totalElements: inspections.length,
    totalPages: Math.ceil(inspections.length / size),
    page,
    inspections: paged,
  });
});

app.get('/api/v1/inspections/:id', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const inspection = (isAgronomist(req)
    ? router.db.get('field-inspections').find({ id: parseId(req.params.id) })
    : router.db.get('field-inspections').find({ id: parseId(req.params.id), userId })).value();

  if (!inspection) {
    return res.status(404).json({ code: 'INSPECTION_NOT_FOUND', message: 'Inspeccion no encontrada.' });
  }

  const interventions = router.db
    .get('interventions')
    .filter({ monitoringZoneId: inspection.monitoringZoneId, plantationId: inspection.plantationId })
    .value();

  res.json({ ...inspection, interventions });
});

app.get('/api/v1/interventions', (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  let interventions = isAgronomist(req)
    ? router.db.get('interventions').value()
    : router.db.get('interventions').filter({ userId }).value();

  if (req.query.plantationId) {
    interventions = interventions.filter((i) => i.plantationId === parseId(req.query.plantationId));
  }
  if (req.query.recommendationId) {
    interventions = interventions.filter((i) => i.recommendationId === parseId(req.query.recommendationId));
  }

  interventions.sort((a, b) => new Date(b.executedAt) - new Date(a.executedAt));

  res.json({ interventions });
});

app.use(auth.rewriter({
  '/api/v1/auth/register': '/register',
  '/api/v1/auth/login': '/login'
}));
app.use(auth);
app.use(router);

app.listen(PORT, () => {
  console.log(`\n  \u{1F334} Smart Palm Mock API \u2192 http://localhost:${PORT}\n`);
  console.log('  \u{1F511} Login: carlos.mendez@email.com / SmartPalm2026!');
  console.log('  \u{1F511} Login: maria.tuesta@email.com / SmartPalm2026!\n');
});
