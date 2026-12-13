-- =============================================================================
-- PriorityCare: MySQL / MariaDB schema (XAMPP)
-- =============================================================================
-- You normally don't need to run this by hand: the PHP API (api/index.php)
-- creates the database from this file the first time it is called.
--
-- To import it yourself instead: open http://localhost/phpmyadmin,
-- click "Import", choose this file, and press "Import" (or "Go").
-- It is safe to run again: nothing is dropped and seed rows are skipped
-- when they already exist.
--
-- Tables
--   responder_units   the field units (Unit Alpha, Unit Bravo, ...) + their last GPS position
--   users             logins: admin dispatchers, field responders (one unit each), residents
--   evacuation_centers shelters with capacity / occupancy / status (Open, Near Full, Full)
--   incidents         one row per incident (ids are sequential: INC-101, INC-102, ...)
--   incident_notes    timestamped field notes, many per incident
--   status_timeline   audit log of every status change / reassignment
--   app_state         counters: last incident number, data version (for live refresh)
--
-- View
--   unit_availability Available / Busy per unit (busy = holds an active incident)
--
-- All times are stored in UTC.
-- Works on MariaDB 10.4+ (XAMPP) and MySQL 8.0.16+.
-- =============================================================================

CREATE DATABASE IF NOT EXISTS prioritycare
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE prioritycare;

SET time_zone = '+00:00';


-- -----------------------------------------------------------------------------
-- 1. Responder units
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS responder_units (
  name        VARCHAR(64)  NOT NULL,
  callsign    VARCHAR(32)  NOT NULL DEFAULT '',
  unit_type   VARCHAR(16)  NOT NULL DEFAULT 'rescue',
  -- Last GPS fix sent by the unit's responder (api action update_location).
  lat                  DOUBLE       NULL,
  lng                  DOUBLE       NULL,
  location_accuracy    FLOAT        NULL,
  location_source      VARCHAR(16)  NULL,
  location_updated_at  DATETIME(3)  NULL,
  created_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (name),
  CONSTRAINT chk_units_type CHECK (unit_type IN ('rescue', 'medical'))
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;


-- -----------------------------------------------------------------------------
-- 1b. Users (logins)
-- -----------------------------------------------------------------------------
-- password_hash holds a bcrypt hash made by PHP password_hash(); never plain text.
-- A responder belongs to one unit (unit_name); admins have no unit.
CREATE TABLE IF NOT EXISTS users (
  id             INT UNSIGNED  NOT NULL AUTO_INCREMENT,
  username       VARCHAR(50)   NOT NULL,
  password_hash  VARCHAR(255)  NOT NULL,
  full_name      VARCHAR(100)  NOT NULL,
  role           VARCHAR(16)   NOT NULL,
  unit_name      VARCHAR(64)   NULL,
  is_active      TINYINT(1)    NOT NULL DEFAULT 1,
  last_login_at  DATETIME(3)   NULL,
  created_at     DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_username (username),
  CONSTRAINT fk_users_unit FOREIGN KEY (unit_name) REFERENCES responder_units (name),
  CONSTRAINT chk_users_role CHECK (role IN ('admin', 'responder', 'resident'))
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;


-- -----------------------------------------------------------------------------
-- 1c. Evacuation centers
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS evacuation_centers (
  id                 INT UNSIGNED  NOT NULL AUTO_INCREMENT,
  name               VARCHAR(150)  NOT NULL,
  address            VARCHAR(255)  NOT NULL DEFAULT '',
  lat                DOUBLE        NOT NULL,
  lng                DOUBLE        NOT NULL,
  capacity           INT UNSIGNED  NOT NULL DEFAULT 0,
  current_occupancy  INT UNSIGNED  NOT NULL DEFAULT 0,
  status             VARCHAR(16)   NOT NULL DEFAULT 'Open',
  updated_at         DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_evac_name (name),
  CONSTRAINT chk_evac_status CHECK (status IN ('Open', 'Near Full', 'Full')),
  CONSTRAINT chk_evac_lat CHECK (lat BETWEEN -90 AND 90),
  CONSTRAINT chk_evac_lng CHECK (lng BETWEEN -180 AND 180)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;


-- -----------------------------------------------------------------------------
-- 2. Incidents
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS incidents (
  id                VARCHAR(20)   NOT NULL,
  title             VARCHAR(200)  NOT NULL,
  location          VARCHAR(255)  NOT NULL,
  severity          VARCHAR(16)   NOT NULL DEFAULT 'medium',
  status            VARCHAR(24)   NOT NULL DEFAULT 'pending',
  type              VARCHAR(32)   NOT NULL DEFAULT 'other',
  victim_count      INT UNSIGNED  NOT NULL DEFAULT 0,
  victim_condition  VARCHAR(16)   NOT NULL DEFAULT 'unknown',
  latitude          DOUBLE        NULL,
  longitude         DOUBLE        NULL,
  reporter          VARCHAR(200)  NOT NULL DEFAULT '',
  assigned_unit     VARCHAR(64)   NULL,
  -- Where victims are taken (set by dispatch or the responder; api action assign_evac_center).
  reporter_user_id  INT UNSIGNED  NULL,
  target_evac_center_id INT UNSIGNED NULL,
  created_at        DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at        DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_incidents_status (status),
  KEY idx_incidents_severity (severity),
  KEY idx_incidents_unit (assigned_unit),
  KEY idx_incidents_created (created_at),
  CONSTRAINT fk_incidents_unit FOREIGN KEY (assigned_unit) REFERENCES responder_units (name),
  CONSTRAINT fk_incidents_evac FOREIGN KEY (target_evac_center_id) REFERENCES evacuation_centers (id) ON DELETE SET NULL,
  CONSTRAINT fk_incidents_reporter FOREIGN KEY (reporter_user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT chk_incidents_title CHECK (CHAR_LENGTH(TRIM(title)) > 0),
  CONSTRAINT chk_incidents_location CHECK (CHAR_LENGTH(TRIM(location)) > 0),
  CONSTRAINT chk_incidents_severity CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  CONSTRAINT chk_incidents_status CHECK (status IN ('pending', 'assigned', 'en_route', 'on_scene',
                                                    'rescue_in_progress', 'resolved')),
  CONSTRAINT chk_incidents_type CHECK (type IN ('flood', 'fire', 'earthquake', 'landslide', 'typhoon',
                                                'road_obstruction', 'medical', 'structural_collapse', 'other')),
  CONSTRAINT chk_incidents_condition CHECK (victim_condition IN ('unknown', 'stable', 'injured', 'critical',
                                                                 'trapped', 'deceased')),
  CONSTRAINT chk_incidents_lat CHECK (latitude IS NULL OR latitude BETWEEN -90 AND 90),
  CONSTRAINT chk_incidents_lng CHECK (longitude IS NULL OR longitude BETWEEN -180 AND 180),
  -- Coordinates are both set or both empty.
  CONSTRAINT chk_incidents_coords CHECK ((latitude IS NULL) = (longitude IS NULL)),
  -- A unit must be assigned while the incident is being worked.
  CONSTRAINT chk_incidents_active_unit CHECK (status IN ('pending', 'resolved') OR assigned_unit IS NOT NULL)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;


-- -----------------------------------------------------------------------------
-- 3. Incident notes
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS incident_notes (
  id           CHAR(36)      NOT NULL,
  incident_id  VARCHAR(20)   NOT NULL,
  text         TEXT          NOT NULL,
  author       VARCHAR(100)  NOT NULL DEFAULT 'Unknown',
  created_at   DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_notes_incident (incident_id, created_at),
  CONSTRAINT fk_notes_incident FOREIGN KEY (incident_id) REFERENCES incidents (id) ON DELETE CASCADE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;


-- -----------------------------------------------------------------------------
-- 4. Status timeline (audit log, written only by the PHP API)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS status_timeline (
  id           CHAR(36)      NOT NULL,
  incident_id  VARCHAR(20)   NOT NULL,
  from_status  VARCHAR(24)   NULL,
  to_status    VARCHAR(24)   NOT NULL,
  changed_by   VARCHAR(100)  NOT NULL DEFAULT 'Unknown',
  reason       VARCHAR(255)  NOT NULL DEFAULT '',
  changed_at   DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_timeline_incident (incident_id, changed_at),
  CONSTRAINT fk_timeline_incident FOREIGN KEY (incident_id) REFERENCES incidents (id) ON DELETE CASCADE,
  CONSTRAINT chk_timeline_to CHECK (to_status IN ('pending', 'assigned', 'en_route', 'on_scene',
                                                  'rescue_in_progress', 'resolved')),
  CONSTRAINT chk_timeline_from CHECK (from_status IS NULL OR from_status IN ('pending', 'assigned', 'en_route',
                                                  'on_scene', 'rescue_in_progress', 'resolved'))
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;


-- -----------------------------------------------------------------------------
-- 5. App state (counters)
-- -----------------------------------------------------------------------------
-- incident_seq: last incident number handed out (ids are never reused, even after a delete)
-- data_version: bumped on every write; browsers poll it to refresh straight away
CREATE TABLE IF NOT EXISTS app_state (
  name   VARCHAR(32)  NOT NULL,
  value  BIGINT       NOT NULL DEFAULT 0,
  PRIMARY KEY (name)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;


-- -----------------------------------------------------------------------------
-- 6. Unit availability view
-- -----------------------------------------------------------------------------
CREATE OR REPLACE VIEW unit_availability AS
SELECT
  u.name,
  u.callsign,
  u.unit_type,
  COUNT(i.id) = 0 AS available,
  COUNT(i.id)     AS active_count,
  COALESCE(GROUP_CONCAT(i.id ORDER BY i.id SEPARATOR ','), '') AS active_incident_ids
FROM responder_units u
LEFT JOIN incidents i
  ON i.assigned_unit = u.name
 AND i.status IN ('assigned', 'en_route', 'on_scene', 'rescue_in_progress')
GROUP BY u.name, u.callsign, u.unit_type;


-- -----------------------------------------------------------------------------
-- 7. Seed data (skipped for rows that already exist)
-- -----------------------------------------------------------------------------
INSERT IGNORE INTO app_state (name, value) VALUES ('incident_seq', 100), ('data_version', 0);

INSERT IGNORE INTO responder_units (name, callsign, unit_type) VALUES
  ('Unit Alpha',   'ALPHA',   'rescue'),
  ('Unit Bravo',   'BRAVO',   'rescue'),
  ('Unit Charlie', 'CHARLIE', 'rescue'),
  ('Med Team 1',   'MED-1',   'medical');

-- Demo evacuation centers around Lapu-Lapu City / Cebu.
-- Coordinates are approximate: check them against your LGU's official list before real use.
INSERT IGNORE INTO evacuation_centers (name, address, lat, lng, capacity, current_occupancy, status) VALUES
  ('Hoops Dome Evacuation Center',          'Hoops Dome, Lapu-Lapu City',                     10.3117, 123.9496, 1500,  420, 'Open'),
  ('Lapu-Lapu City Central School',         'Poblacion, Lapu-Lapu City',                      10.3104, 123.9474,  600,  510, 'Near Full'),
  ('Basak Elementary School',               'Basak, Lapu-Lapu City',                          10.2921, 123.9632,  400,  400, 'Full'),
  ('Marigondon Barangay Gymnasium',         'Marigondon, Lapu-Lapu City',                     10.2748, 123.9766,  350,  120, 'Open'),
  ('Cebu City Sports Center',               'Osmeña Blvd, Cebu City',                         10.2996, 123.8958, 2000,  650, 'Open');

-- Demo logins (change or delete these before real use):
--   admin       / admin123   Admin dispatcher
--   responder1  / resp123    Unit Alpha
--   responder2  / resp123    Unit Bravo
--   responder3  / resp123    Unit Charlie
--   medic1      / resp123    Med Team 1
INSERT IGNORE INTO users (username, password_hash, full_name, role, unit_name) VALUES
  ('admin',      '$2y$10$CL6Lnf.kTrhv0Wlz154/tOMQp1ah3cGT9mKgUkcEbrvHJlcxlMuZG', 'Admin Dispatcher', 'admin',     NULL),
  ('responder1', '$2y$10$bMbsSi.YJ/yboir3.DcMIu49.JWjtN1ZbFpJVYZa4jyjaemeYMLZ6', 'Alpha Team Lead',  'responder', 'Unit Alpha'),
  ('responder2', '$2y$10$bMbsSi.YJ/yboir3.DcMIu49.JWjtN1ZbFpJVYZa4jyjaemeYMLZ6', 'Bravo Team Lead',  'responder', 'Unit Bravo'),
  ('responder3', '$2y$10$bMbsSi.YJ/yboir3.DcMIu49.JWjtN1ZbFpJVYZa4jyjaemeYMLZ6', 'Charlie Team Lead','responder', 'Unit Charlie'),
  ('medic1',     '$2y$10$bMbsSi.YJ/yboir3.DcMIu49.JWjtN1ZbFpJVYZa4jyjaemeYMLZ6', 'Med Team Lead',    'responder', 'Med Team 1'),
  ('resident1',  '$2y$10$19TDpihvg8qVpPhvKbg7a.Xr/lomh8C8Sd8Sy5kJnTZuhIy89J/PW', 'Maria Santos',     'resident',  NULL),
  ('resident2',  '$2y$10$19TDpihvg8qVpPhvKbg7a.Xr/lomh8C8Sd8Sy5kJnTZuhIy89J/PW', 'Juan Dela Cruz',   'resident',  NULL);

INSERT IGNORE INTO incidents
  (id, title, location, severity, status, type, victim_count, victim_condition,
   latitude, longitude, reporter, assigned_unit)
VALUES
  ('INC-101', 'Flash flood stranded family', 'Sitio Riverside, Zone 2', 'critical', 'assigned',
   'flood', 4, 'trapped', 10.301, 123.906, 'Barangay hotline', 'Unit Alpha'),
  ('INC-102', 'Fallen tree blocking road', 'Main Highway Km 4', 'medium', 'en_route',
   'road_obstruction', 0, 'unknown', 10.332, 123.929, 'Passing motorist', 'Unit Bravo');

INSERT INTO status_timeline (id, incident_id, from_status, to_status, changed_by, reason, changed_at)
SELECT UUID(), s.incident_id, s.from_status, s.to_status, s.changed_by, s.reason,
       i.created_at + INTERVAL (s.seq * 1000) MICROSECOND
FROM (
  SELECT 'INC-101' AS incident_id, NULL AS from_status, 'pending' AS to_status,
         'Admin Dispatcher' AS changed_by, 'Incident created' AS reason, 0 AS seq
  UNION ALL SELECT 'INC-101', 'pending', 'assigned', 'Admin Dispatcher', 'Assigned to Unit Alpha', 1
  UNION ALL SELECT 'INC-102', NULL, 'pending', 'Admin Dispatcher', 'Incident created', 0
  UNION ALL SELECT 'INC-102', 'pending', 'assigned', 'Admin Dispatcher', 'Assigned to Unit Bravo', 1
  UNION ALL SELECT 'INC-102', 'assigned', 'en_route', 'Unit Bravo', '', 2
) AS s
JOIN incidents i ON i.id = s.incident_id
WHERE NOT EXISTS (SELECT 1 FROM status_timeline t WHERE t.incident_id = s.incident_id);

INSERT INTO incident_notes (id, incident_id, text, author)
SELECT UUID(), v.incident_id, v.text, v.author
FROM (
  SELECT 'INC-101' AS incident_id, 'Water rising near ground floor.' AS text, 'Admin Dispatcher' AS author
  UNION ALL SELECT 'INC-102', 'Clearing debris before ambulance passes.', 'Unit Bravo'
) AS v
JOIN incidents i ON i.id = v.incident_id
WHERE NOT EXISTS (SELECT 1 FROM incident_notes n WHERE n.incident_id = v.incident_id);

-- Keep the id counter ahead of any seeded / imported ids.
UPDATE app_state
SET value = GREATEST(value, COALESCE((SELECT MAX(CAST(SUBSTRING(id, 5) AS UNSIGNED)) FROM incidents), 100))
WHERE name = 'incident_seq';
