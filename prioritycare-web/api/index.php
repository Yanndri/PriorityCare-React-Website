<?php
/**
 * PriorityCare REST API (PHP + MySQL / MariaDB, made for XAMPP).
 *
 * One file, no frameworks. Every request names an action in the query string,
 * e.g. api/index.php?action=list. Bodies and answers are JSON.
 *
 * Auth (PHP session cookie)
 *   POST   ?action=login              { username, password }  → { user }
 *   POST   ?action=logout                                     → { ok }
 *   GET    ?action=me                                         → { user | null }
 *
 * Incidents (login required; create/delete/edit = admin only)
 *   GET    ?action=list[&status=..&severity=..&unit=..&q=..]  → { incidents, units, version }
 *   GET    ?action=read&id=INC-101                            → { incident }
 *   POST   ?action=create                                     → { id }
 *   PATCH  ?action=update&id=INC-101                          → { ok }   (details, status, assigned_unit)
 *   DELETE ?action=delete&id=INC-101                          → { ok }
 *
 * Notes, timeline, units, live refresh (login required)
 *   POST   ?action=add_note&id=INC-101   { text }             → { id }
 *
 * Maps (login required)
 *   POST   ?action=update_location       { lat, lng, accuracy?, source? }  responders → { ok }
 *   GET    ?action=evacuation_centers                         → { centers }
 *   POST   ?action=assign_evac_center&id=INC-101
 *          { center_id }      pick a center   | { center_id: null } clear
 *          { nearest: true }  nearest center that isn't Full (from the incident, or from_lat/from_lng)
 *
 *   GET    ?action=status_timeline&id=INC-101                 → { timeline }
 *   GET    ?action=list_units                                 → { units }  (with available / busy)
 *   GET    ?action=version                                    → { version } (changes after every write)
 *   GET    ?action=health  (no login)                         → { ok, database, server }
 *
 * Residents (role "resident")
 *   POST   ?action=report_emergency  { lat, lng, type?, severity?, victim_count?, victim_condition?, details?, location? } → { id }
 *   GET    ?action=my_reports                                 → { reports } their own reports, each with
 *          notes, timeline, evacuation center and the assigned unit's live position while active
 *   POST   ?action=add_note&id=INC-…  (own reports only)
 *   Residents cannot use any other incident, unit or map action.
 *
 * Responders may only move incidents assigned to their own unit one step
 * forward (Assigned → En Route → On Scene → Rescue in Progress → Resolved)
 * and add notes to them. Who made a change is always taken from the session,
 * never from the request body.
 *
 * Rows use the database column names (snake_case); each incident carries its
 * notes in "incident_notes" and its audit log in "status_timeline". Errors
 * answer { error: "message" } with a 4xx/5xx status.
 */

declare(strict_types=1);

const STATUSES = ['pending', 'assigned', 'en_route', 'on_scene', 'rescue_in_progress', 'resolved'];
const ACTIVE_STATUSES = ['assigned', 'en_route', 'on_scene', 'rescue_in_progress'];
const SEVERITIES = ['low', 'medium', 'high', 'critical'];
const INCIDENT_TYPES = ['flood', 'fire', 'earthquake', 'landslide', 'typhoon', 'road_obstruction', 'medical',
    'structural_collapse', 'other'];
const VICTIM_CONDITIONS = ['unknown', 'stable', 'injured', 'critical', 'trapped', 'deceased'];
const RESPONDER_FLOW = ['assigned', 'en_route', 'on_scene', 'rescue_in_progress', 'resolved'];
const REQUIRED_TABLES = ['app_state', 'users', 'responder_units', 'evacuation_centers', 'incidents', 'incident_notes', 'status_timeline'];
const SCHEMA_VERSION = 5;
const EVAC_STATUSES = ['Open', 'Near Full', 'Full'];

final class ApiError extends Exception
{
    public int $status;

    public function __construct(string $message, int $status = 400)
    {
        parent::__construct($message);
        $this->status = $status;
    }
}

// -----------------------------------------------------------------------------
// HTTP plumbing
// -----------------------------------------------------------------------------

$config = require __DIR__ . '/config.php';

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
if (!empty($config['allow_cors']) && !empty($_SERVER['HTTP_ORIGIN'])) {
    // Login cookies need an exact origin (not "*") plus Allow-Credentials.
    header('Access-Control-Allow-Origin: ' . $_SERVER['HTTP_ORIGIN']);
    header('Access-Control-Allow-Credentials: true');
    header('Access-Control-Allow-Methods: GET, POST, PATCH, DELETE, OPTIONS');
    header('Access-Control-Allow-Headers: Content-Type');
    header('Vary: Origin');
}

$method = strtoupper($_SERVER['REQUEST_METHOD'] ?? 'GET');
if ($method === 'OPTIONS') {
    http_response_code(204);
    exit;
}

session_name('PRIORITYCARE_SID');
session_set_cookie_params([
    'lifetime' => 0,
    'path' => '/',
    'httponly' => true,
    'samesite' => 'Lax',
    'secure' => !empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off',
]);
session_start();

function send(array $data, int $status = 200): void
{
    http_response_code($status);
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function readBody(): array
{
    $raw = file_get_contents('php://input');
    if ($raw === false || trim($raw) === '') {
        return [];
    }
    $data = json_decode($raw, true);
    if (!is_array($data)) {
        throw new ApiError('Request body must be a JSON object.');
    }
    return $data;
}

// -----------------------------------------------------------------------------
// Database connection + first-run install
// -----------------------------------------------------------------------------

function connectDb(array $c): PDO
{
    $dsn = sprintf('mysql:host=%s;port=%d;charset=utf8mb4', $c['host'], (int) $c['port']);
    try {
        $pdo = new PDO($dsn, $c['user'], $c['pass'], [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
            PDO::ATTR_STRINGIFY_FETCHES => false,
        ]);
    } catch (PDOException $e) {
        throw new ApiError('Cannot reach MySQL. Start MySQL in the XAMPP Control Panel and check api/config.php. ('
            . $e->getMessage() . ')', 503);
    }
    $pdo->exec("SET time_zone = '+00:00'");

    $db = str_replace('`', '', (string) $c['dbname']);
    $hasDb = (bool) $pdo->query('SHOW DATABASES LIKE ' . $pdo->quote($db))->fetchColumn();
    if ($hasDb) {
        $pdo->exec("USE `$db`");
        // Upgrade older installs: (re)run the idempotent schema if any table is missing.
        $have = $pdo->query('SHOW TABLES')->fetchAll(PDO::FETCH_COLUMN);
        $hasDb = count(array_diff(REQUIRED_TABLES, $have)) === 0;
    }
    if (!$hasDb) {
        if (empty($c['auto_install'])) {
            throw new ApiError("Database '$db' is not set up. Import database/schema.sql in phpMyAdmin.", 503);
        }
        installSchema($pdo);
        $pdo->exec("USE `$db`");
    }
    migrateColumns($pdo);
    return $pdo;
}

/**
 * Add columns that newer versions need to databases created by older versions.
 * CREATE TABLE IF NOT EXISTS never changes an existing table, so this does it.
 */
function migrateColumns(PDO $pdo): void
{
    $version = (int) $pdo->query("SELECT COALESCE(MAX(value), 0) FROM app_state WHERE name = 'schema_version'")->fetchColumn();
    if ($version >= SCHEMA_VERSION) {
        return;
    }
    $needed = [
        ['responder_units', 'lat', 'DOUBLE NULL'],
        ['responder_units', 'lng', 'DOUBLE NULL'],
        ['responder_units', 'location_accuracy', 'FLOAT NULL'],
        ['responder_units', 'location_source', 'VARCHAR(16) NULL'],
        ['responder_units', 'location_updated_at', 'DATETIME(3) NULL'],
        ['incidents', 'target_evac_center_id', 'INT UNSIGNED NULL'],
        ['incidents', 'reporter_user_id', 'INT UNSIGNED NULL'],
    ];
    $have = array_flip($pdo->query("SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME) FROM information_schema.COLUMNS
                                    WHERE TABLE_SCHEMA = DATABASE()")->fetchAll(PDO::FETCH_COLUMN));
    foreach ($needed as [$table, $column, $definition]) {
        if (!isset($have["$table.$column"])) {
            $pdo->exec("ALTER TABLE `$table` ADD COLUMN `$column` $definition");
            if ($table === 'incidents' && $column === 'target_evac_center_id') {
                $pdo->exec('ALTER TABLE incidents ADD CONSTRAINT fk_incidents_evac FOREIGN KEY (target_evac_center_id)
                            REFERENCES evacuation_centers (id) ON DELETE SET NULL');
            }
            if ($table === 'incidents' && $column === 'reporter_user_id') {
                $pdo->exec('ALTER TABLE incidents ADD CONSTRAINT fk_incidents_reporter FOREIGN KEY (reporter_user_id)
                            REFERENCES users (id) ON DELETE SET NULL');
            }
        }
    }
    if ($version < 5) {
        // Allow the 'resident' role (older installs only allowed admin / responder).
        $checks = $pdo->query("SELECT CHECK_CLAUSE FROM information_schema.CHECK_CONSTRAINTS
                               WHERE CONSTRAINT_SCHEMA = DATABASE() AND CONSTRAINT_NAME = 'chk_users_role'")->fetchAll(PDO::FETCH_COLUMN);
        if ($checks && strpos(implode(' ', $checks), 'resident') === false) {
            try {
                $pdo->exec('ALTER TABLE users DROP CONSTRAINT chk_users_role');   // MariaDB, MySQL 8.0.19+
            } catch (PDOException $e) {
                $pdo->exec('ALTER TABLE users DROP CHECK chk_users_role');        // older MySQL 8
            }
            $pdo->exec("ALTER TABLE users ADD CONSTRAINT chk_users_role CHECK (role IN ('admin', 'responder', 'resident'))");
        }
        $hash = '$2y$10$19TDpihvg8qVpPhvKbg7a.Xr/lomh8C8Sd8Sy5kJnTZuhIy89J/PW'; // res123
        $st = $pdo->prepare("INSERT IGNORE INTO users (username, password_hash, full_name, role, unit_name) VALUES (?, ?, ?, 'resident', NULL)");
        $st->execute(['resident1', $hash, 'Maria Santos']);
        $st->execute(['resident2', $hash, 'Juan Dela Cruz']);
    }
    $pdo->prepare("INSERT INTO app_state (name, value) VALUES ('schema_version', ?) ON DUPLICATE KEY UPDATE value = VALUES(value)")
        ->execute([SCHEMA_VERSION]);
}

/** Run database/schema.sql statement by statement. */
function installSchema(PDO $pdo): void
{
    $file = dirname(__DIR__) . '/database/schema.sql';
    $sql = @file_get_contents($file);
    if ($sql === false) {
        throw new ApiError('database/schema.sql is missing, so the database cannot be created.', 500);
    }
    $lines = array_filter(
        preg_split('/\R/', $sql),
        static fn ($line) => !preg_match('/^\s*--/', $line)
    );
    $statements = preg_split('/;\s*(?:\R|$)/', implode("\n", $lines));
    foreach ($statements as $statement) {
        if (trim($statement) !== '') {
            $pdo->exec($statement);
        }
    }
}

// -----------------------------------------------------------------------------
// Small helpers
// -----------------------------------------------------------------------------

function uuid4(): string
{
    $b = random_bytes(16);
    $b[6] = chr((ord($b[6]) & 0x0f) | 0x40);
    $b[8] = chr((ord($b[8]) & 0x3f) | 0x80);
    return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($b), 4));
}

/** Current UTC time with milliseconds, in MySQL DATETIME(3) format. */
function nowDb(): string
{
    return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d H:i:s.v');
}

/** "2026-12-12 13:59:43.705" → "2026-12-12T13:59:43.705Z" */
function iso(?string $value): ?string
{
    if ($value === null || $value === '') {
        return null;
    }
    $value = str_replace(' ', 'T', $value);
    if (strpos($value, '.') === false) {
        $value .= '.000';
    }
    return substr($value, 0, 23) . 'Z';
}

function text($value, string $field, int $max, bool $required): string
{
    if ($value !== null && !is_string($value) && !is_int($value) && !is_float($value)) {
        throw new ApiError("$field must be text.");
    }
    $clean = trim((string) ($value ?? ''));
    if ($required && $clean === '') {
        throw new ApiError("$field is required.");
    }
    if (mb_strlen($clean) > $max) {
        throw new ApiError("$field is too long (max $max characters).");
    }
    return $clean;
}

function oneOf($value, array $allowed, string $field): string
{
    if (!is_string($value) || !in_array($value, $allowed, true)) {
        throw new ApiError("Invalid $field: " . (is_scalar($value) ? (string) $value : gettype($value)));
    }
    return $value;
}

function number($value, string $field, float $min, float $max): ?float
{
    if ($value === null || $value === '') {
        return null;
    }
    if (!is_numeric($value)) {
        throw new ApiError("$field must be a number.");
    }
    $n = (float) $value;
    if ($n < $min || $n > $max) {
        throw new ApiError("$field must be between $min and $max.");
    }
    return $n;
}

function victimCount($value): int
{
    if ($value === null || $value === '') {
        return 0;
    }
    if (!is_numeric($value) || (float) $value < 0 || floor((float) $value) != (float) $value) {
        throw new ApiError('Victim count must be a whole number, 0 or more.');
    }
    return (int) $value;
}

function unitOrNull(PDO $pdo, $value): ?string
{
    if ($value === null || $value === '' || $value === 'Unassigned') {
        return null;
    }
    $name = text($value, 'Unit', 64, true);
    $st = $pdo->prepare('SELECT name FROM responder_units WHERE name = ?');
    $st->execute([$name]);
    if (!$st->fetchColumn()) {
        throw new ApiError("Unknown unit: $name");
    }
    return $name;
}

function requireId(): string
{
    $id = trim((string) ($_GET['id'] ?? ''));
    if (!preg_match('/^INC-\d{1,9}$/', $id)) {
        throw new ApiError('A valid incident id (like INC-101) is required.');
    }
    return $id;
}

function dataVersion(PDO $pdo): int
{
    return (int) $pdo->query("SELECT value FROM app_state WHERE name = 'data_version'")->fetchColumn();
}

function bumpVersion(PDO $pdo): void
{
    $pdo->exec("UPDATE app_state SET value = value + 1 WHERE name = 'data_version'");
}

function addTimeline(PDO $pdo, string $incidentId, ?string $from, string $to, string $by, string $reason, string $at): void
{
    $st = $pdo->prepare('INSERT INTO status_timeline (id, incident_id, from_status, to_status, changed_by, reason, changed_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?)');
    $st->execute([uuid4(), $incidentId, $from, $to, mb_substr($by, 0, 100), mb_substr($reason, 0, 255), $at]);
}

/** Validate the fields present in $input. Returns column => value. */
function validateFields(PDO $pdo, array $input, bool $creating): array
{
    $out = [];
    $has = static fn (string $k) => array_key_exists($k, $input);

    if ($creating || $has('title')) $out['title'] = text($input['title'] ?? null, 'Title', 200, true);
    if ($creating || $has('location')) $out['location'] = text($input['location'] ?? null, 'Location', 255, true);
    if ($has('severity')) $out['severity'] = oneOf($input['severity'], SEVERITIES, 'severity');
    if ($has('status')) $out['status'] = oneOf($input['status'], STATUSES, 'status');
    if ($has('type')) $out['type'] = oneOf($input['type'], INCIDENT_TYPES, 'incident type');
    if ($has('victim_count')) $out['victim_count'] = victimCount($input['victim_count']);
    if ($has('victim_condition')) $out['victim_condition'] = oneOf($input['victim_condition'], VICTIM_CONDITIONS, 'victim condition');
    if ($has('latitude')) $out['latitude'] = number($input['latitude'], 'Latitude', -90, 90);
    if ($has('longitude')) $out['longitude'] = number($input['longitude'], 'Longitude', -180, 180);
    if ($has('reporter')) $out['reporter'] = text($input['reporter'], 'Reporter', 200, false);
    if ($has('assigned_unit')) $out['assigned_unit'] = unitOrNull($pdo, $input['assigned_unit']);
    return $out;
}

/** Rules that need the whole row. */
function checkRow(array $row): void
{
    if (($row['latitude'] === null) !== ($row['longitude'] === null)) {
        throw new ApiError('Enter both latitude and longitude, or neither.');
    }
    if (in_array($row['status'], ACTIVE_STATUSES, true) && $row['assigned_unit'] === null) {
        throw new ApiError('Assign a unit before moving to ' . $row['status'] . '.');
    }
}

function formatIncident(array $row): array
{
    return [
        'id' => $row['id'],
        'title' => $row['title'],
        'location' => $row['location'],
        'severity' => $row['severity'],
        'status' => $row['status'],
        'type' => $row['type'],
        'victim_count' => (int) $row['victim_count'],
        'victim_condition' => $row['victim_condition'],
        'latitude' => $row['latitude'] === null ? null : (float) $row['latitude'],
        'longitude' => $row['longitude'] === null ? null : (float) $row['longitude'],
        'reporter' => $row['reporter'],
        'assigned_unit' => $row['assigned_unit'],
        'target_evac_center_id' => isset($row['target_evac_center_id']) ? (int) $row['target_evac_center_id'] : null,
        'reporter_user_id' => isset($row['reporter_user_id']) ? (int) $row['reporter_user_id'] : null,
        'created_at' => iso($row['created_at']),
        'updated_at' => iso($row['updated_at']),
        'incident_notes' => [],
        'status_timeline' => [],
    ];
}

/** Incidents (all, or one id) with their notes and timeline, newest first. */
function loadIncidents(PDO $pdo, ?string $id = null): array
{
    $where = $id === null ? '' : ' WHERE incident_id = ?';
    $args = $id === null ? [] : [$id];

    $st = $pdo->prepare('SELECT * FROM incidents' . ($id === null ? '' : ' WHERE id = ?')
        . ' ORDER BY created_at DESC, CAST(SUBSTRING(id, 5) AS UNSIGNED) DESC');
    $st->execute($args);
    $incidents = [];
    foreach ($st->fetchAll() as $row) {
        $incidents[$row['id']] = formatIncident($row);
    }

    $st = $pdo->prepare('SELECT * FROM incident_notes' . $where . ' ORDER BY created_at, id');
    $st->execute($args);
    foreach ($st->fetchAll() as $n) {
        if (isset($incidents[$n['incident_id']])) {
            $incidents[$n['incident_id']]['incident_notes'][] = [
                'id' => $n['id'], 'incident_id' => $n['incident_id'], 'text' => $n['text'],
                'author' => $n['author'], 'created_at' => iso($n['created_at']),
            ];
        }
    }

    $st = $pdo->prepare('SELECT * FROM status_timeline' . $where . ' ORDER BY changed_at, (from_status IS NOT NULL), id');
    $st->execute($args);
    foreach ($st->fetchAll() as $e) {
        if (isset($incidents[$e['incident_id']])) {
            $incidents[$e['incident_id']]['status_timeline'][] = [
                'id' => $e['id'], 'incident_id' => $e['incident_id'], 'from_status' => $e['from_status'],
                'to_status' => $e['to_status'], 'changed_by' => $e['changed_by'], 'reason' => $e['reason'],
                'changed_at' => iso($e['changed_at']),
            ];
        }
    }
    return array_values($incidents);
}

function loadUnits(PDO $pdo): array
{
    return array_map(static fn ($u) => [
        'name' => $u['name'], 'callsign' => $u['callsign'], 'unit_type' => $u['unit_type'],
        'lat' => $u['lat'] === null ? null : (float) $u['lat'],
        'lng' => $u['lng'] === null ? null : (float) $u['lng'],
        'location_accuracy' => $u['location_accuracy'] === null ? null : (float) $u['location_accuracy'],
        'location_source' => $u['location_source'],
        'location_updated_at' => iso($u['location_updated_at']),
        'created_at' => iso($u['created_at']),
    ], $pdo->query('SELECT * FROM responder_units ORDER BY name')->fetchAll());
}

// -----------------------------------------------------------------------------
// Authentication + permissions
// -----------------------------------------------------------------------------

function publicUser(array $u): array
{
    return [
        'id' => (int) $u['id'],
        'username' => $u['username'],
        'full_name' => $u['full_name'],
        'role' => $u['role'],
        'unit_name' => $u['unit_name'],
    ];
}

/** Logged-in user (fresh from the database), or null. */
function currentUser(PDO $pdo): ?array
{
    $id = $_SESSION['user_id'] ?? null;
    if (!$id) {
        return null;
    }
    $st = $pdo->prepare('SELECT * FROM users WHERE id = ? AND is_active = 1');
    $st->execute([(int) $id]);
    $u = $st->fetch();
    if (!$u) {
        unset($_SESSION['user_id']);
        return null;
    }
    return $u;
}

function requireUser(PDO $pdo, array $roles = []): array
{
    $u = currentUser($pdo);
    if (!$u) {
        throw new ApiError('Please log in.', 401);
    }
    if ($roles && !in_array($u['role'], $roles, true)) {
        throw new ApiError('Your role (' . $u['role'] . ') is not allowed to do this.', 403);
    }
    return $u;
}

/** Name written to the timeline / notes: "Admin Dispatcher" or "Unit Alpha (Alpha Team Lead)". */
function actorName(array $u): string
{
    $name = $u['role'] === 'responder' && $u['unit_name']
        ? $u['unit_name'] . ' (' . $u['full_name'] . ')'
        : ($u['role'] === 'resident' ? $u['full_name'] . ' (resident)' : $u['full_name']);
    return mb_substr($name, 0, 100);
}

function actionLogin(PDO $pdo, array $body): array
{
    $attempts = $_SESSION['login_attempts'] ?? [];
    $attempts = array_values(array_filter($attempts, static fn ($t) => $t > time() - 300));
    if (count($attempts) >= 8) {
        throw new ApiError('Too many failed logins. Wait a few minutes and try again.', 429);
    }
    $username = text($body['username'] ?? null, 'Username', 50, true);
    $password = (string) ($body['password'] ?? '');
    if ($password === '') {
        throw new ApiError('Password is required.');
    }
    $st = $pdo->prepare('SELECT * FROM users WHERE username = ? AND is_active = 1');
    $st->execute([$username]);
    $u = $st->fetch();
    if (!$u || !password_verify($password, $u['password_hash'])) {
        $attempts[] = time();
        $_SESSION['login_attempts'] = $attempts;
        throw new ApiError('Wrong username or password.', 401);
    }
    if (password_needs_rehash($u['password_hash'], PASSWORD_DEFAULT)) {
        $pdo->prepare('UPDATE users SET password_hash = ? WHERE id = ?')
            ->execute([password_hash($password, PASSWORD_DEFAULT), $u['id']]);
    }
    session_regenerate_id(true);
    $_SESSION['user_id'] = (int) $u['id'];
    unset($_SESSION['login_attempts']);
    $pdo->prepare('UPDATE users SET last_login_at = ? WHERE id = ?')->execute([nowDb(), $u['id']]);
    return ['user' => publicUser($u)];
}

function actionLogout(): array
{
    $_SESSION = [];
    if (ini_get('session.use_cookies')) {
        $p = session_get_cookie_params();
        setcookie(session_name(), '', [
            'expires' => time() - 3600, 'path' => $p['path'], 'domain' => $p['domain'],
            'secure' => $p['secure'], 'httponly' => $p['httponly'], 'samesite' => $p['samesite'] ?? 'Lax',
        ]);
    }
    session_destroy();
    return ['ok' => true];
}

/** Responders: own unit's incidents only, status only, one step forward at a time. */
function checkResponderUpdate(array $user, array $old, array $fields): void
{
    if ($old['assigned_unit'] !== $user['unit_name']) {
        throw new ApiError('This incident is not assigned to your unit.', 403);
    }
    $extra = array_diff(array_keys($fields), ['status']);
    if ($extra) {
        throw new ApiError('Responders can only change the status.', 403);
    }
    if (!isset($fields['status']) || $fields['status'] === $old['status']) {
        return;
    }
    $i = array_search($old['status'], RESPONDER_FLOW, true);
    $next = $i === false ? null : (RESPONDER_FLOW[$i + 1] ?? null);
    if ($fields['status'] !== $next) {
        throw new ApiError('Move one step at a time: the next step is '
            . ($next ?? 'none (already resolved)') . '.', 403);
    }
}

/** Units with live Available / Busy status. */
function loadUnitsWithStatus(PDO $pdo): array
{
    $placeholders = implode(', ', array_fill(0, count(ACTIVE_STATUSES), '?'));
    $st = $pdo->prepare("SELECT assigned_unit, id FROM incidents WHERE assigned_unit IS NOT NULL
                         AND status IN ($placeholders) ORDER BY id");
    $st->execute(ACTIVE_STATUSES);
    $busy = [];
    foreach ($st->fetchAll() as $r) {
        $busy[$r['assigned_unit']][] = $r['id'];
    }
    return array_map(static function ($u) use ($busy) {
        $ids = $busy[$u['name']] ?? [];
        return $u + ['available' => count($ids) === 0, 'status' => $ids ? 'Busy' : 'Available', 'active_incident_ids' => $ids];
    }, loadUnits($pdo));
}

/** Optional server-side filters for ?action=list. */
function filterList(array $incidents): array
{
    $status = trim((string) ($_GET['status'] ?? ''));
    $severity = trim((string) ($_GET['severity'] ?? ''));
    $unit = trim((string) ($_GET['unit'] ?? ''));
    $q = mb_strtolower(trim((string) ($_GET['q'] ?? '')));
    return array_values(array_filter($incidents, static function ($i) use ($status, $severity, $unit, $q) {
        if ($status !== '' && $status !== 'all' && !in_array($i['status'], explode(',', $status), true)) return false;
        if ($severity !== '' && $severity !== 'all' && !in_array($i['severity'], explode(',', $severity), true)) return false;
        if ($unit === 'unassigned' && $i['assigned_unit'] !== null) return false;
        if ($unit !== '' && $unit !== 'unassigned' && $unit !== 'all' && $i['assigned_unit'] !== $unit) return false;
        if ($q === '') return true;
        $hay = mb_strtolower(implode(' ', [$i['id'], $i['title'], $i['location'], $i['reporter'], $i['assigned_unit'] ?? '', $i['type']]));
        return mb_strpos($hay, $q) !== false;
    }));
}

// -----------------------------------------------------------------------------
// Maps: responder GPS + evacuation centers
// -----------------------------------------------------------------------------

/** Great-circle distance in km. */
function haversineKm(float $lat1, float $lng1, float $lat2, float $lng2): float
{
    $r = 6371.0;
    $dLat = deg2rad($lat2 - $lat1);
    $dLng = deg2rad($lng2 - $lng1);
    $a = sin($dLat / 2) ** 2 + cos(deg2rad($lat1)) * cos(deg2rad($lat2)) * sin($dLng / 2) ** 2;
    return 2 * $r * asin(min(1.0, sqrt($a)));
}

function formatCenter(array $c, array $targets = []): array
{
    $cap = (int) $c['capacity'];
    $occ = (int) $c['current_occupancy'];
    return [
        'id' => (int) $c['id'],
        'name' => $c['name'],
        'address' => $c['address'],
        'lat' => (float) $c['lat'],
        'lng' => (float) $c['lng'],
        'capacity' => $cap,
        'current_occupancy' => $occ,
        'available_slots' => max(0, $cap - $occ),
        'occupancy_percent' => $cap > 0 ? (int) round($occ * 100 / $cap) : 100,
        'status' => $c['status'],
        'incoming_incident_ids' => $targets[(int) $c['id']] ?? [],
        'updated_at' => iso($c['updated_at']),
    ];
}

function loadCenters(PDO $pdo): array
{
    $targets = [];
    $placeholders = implode(', ', array_fill(0, count(ACTIVE_STATUSES), '?'));
    $st = $pdo->prepare("SELECT target_evac_center_id AS c, id FROM incidents
                         WHERE target_evac_center_id IS NOT NULL AND status IN ($placeholders) ORDER BY id");
    $st->execute(ACTIVE_STATUSES);
    foreach ($st->fetchAll() as $r) {
        $targets[(int) $r['c']][] = $r['id'];
    }
    return array_map(static fn ($c) => formatCenter($c, $targets),
        $pdo->query('SELECT * FROM evacuation_centers ORDER BY name')->fetchAll());
}

function actionUpdateLocation(PDO $pdo, array $user, array $body): array
{
    if ($user['role'] !== 'responder' || !$user['unit_name']) {
        throw new ApiError('Only responders with a unit can share a location.', 403);
    }
    $lat = number($body['lat'] ?? null, 'Latitude', -90, 90);
    $lng = number($body['lng'] ?? null, 'Longitude', -180, 180);
    if ($lat === null || $lng === null) {
        throw new ApiError('lat and lng are required.');
    }
    $accuracy = number($body['accuracy'] ?? null, 'Accuracy', 0, 100000);
    $source = in_array($body['source'] ?? 'gps', ['gps', 'simulated', 'manual'], true) ? ($body['source'] ?? 'gps') : 'gps';
    $now = nowDb();
    $pdo->prepare('UPDATE responder_units SET lat = ?, lng = ?, location_accuracy = ?, location_source = ?, location_updated_at = ?
                   WHERE name = ?')->execute([$lat, $lng, $accuracy, $source, $now, $user['unit_name']]);
    // No data_version bump: maps poll positions on their own, so a moving unit
    // doesn't make every page reload all incidents every few seconds.
    return ['ok' => true, 'unit' => $user['unit_name'], 'updated_at' => iso($now)];
}

function actionAssignEvacCenter(PDO $pdo, array $user, string $id, array $body): array
{
    $st = $pdo->prepare('SELECT * FROM incidents WHERE id = ?');
    $st->execute([$id]);
    $inc = $st->fetch();
    if (!$inc) {
        throw new ApiError("Incident $id not found.", 404);
    }
    if ($user['role'] === 'responder' && $inc['assigned_unit'] !== $user['unit_name']) {
        throw new ApiError('This incident is not assigned to your unit.', 403);
    }

    $center = null;
    if (!empty($body['nearest'])) {
        $fromLat = number($body['from_lat'] ?? $inc['latitude'], 'Latitude', -90, 90);
        $fromLng = number($body['from_lng'] ?? $inc['longitude'], 'Longitude', -180, 180);
        if ($fromLat === null || $fromLng === null) {
            throw new ApiError('This incident has no coordinates, so the nearest center cannot be found. Pick one instead.');
        }
        $best = null;
        foreach ($pdo->query("SELECT * FROM evacuation_centers WHERE status <> 'Full'")->fetchAll() as $c) {
            $d = haversineKm($fromLat, $fromLng, (float) $c['lat'], (float) $c['lng']);
            if ($best === null || $d < $best[0]) {
                $best = [$d, $c];
            }
        }
        if (!$best) {
            throw new ApiError('Every evacuation center is Full.', 409);
        }
        $center = $best[1];
    } elseif (array_key_exists('center_id', $body) && $body['center_id'] !== null && $body['center_id'] !== '') {
        if (!is_numeric($body['center_id'])) {
            throw new ApiError('center_id must be a number.');
        }
        $st = $pdo->prepare('SELECT * FROM evacuation_centers WHERE id = ?');
        $st->execute([(int) $body['center_id']]);
        $center = $st->fetch();
        if (!$center) {
            throw new ApiError('Evacuation center not found.', 404);
        }
        if ($center['status'] === 'Full' && empty($body['allow_full'])) {
            throw new ApiError($center['name'] . ' is Full. Choose another center.', 409);
        }
    } elseif (!array_key_exists('center_id', $body)) {
        throw new ApiError('Send center_id (or null to clear) or nearest: true.');
    }

    $newId = $center ? (int) $center['id'] : null;
    $oldId = $inc['target_evac_center_id'] === null ? null : (int) $inc['target_evac_center_id'];
    if ($newId !== $oldId) {
        $now = nowDb();
        $pdo->beginTransaction();
        try {
            $pdo->prepare('UPDATE incidents SET target_evac_center_id = ?, updated_at = ? WHERE id = ?')->execute([$newId, $now, $id]);
            $text = $center ? 'Evacuation destination set: ' . $center['name'] : 'Evacuation destination cleared';
            $pdo->prepare('INSERT INTO incident_notes (id, incident_id, text, author, created_at) VALUES (?, ?, ?, ?, ?)')
                ->execute([uuid4(), $id, $text, actorName($user), $now]);
            bumpVersion($pdo);
            $pdo->commit();
        } catch (Throwable $e) {
            $pdo->rollBack();
            throw $e;
        }
    }
    return ['ok' => true, 'center' => $center ? formatCenter($center) : null];
}

// -----------------------------------------------------------------------------
// Actions
// -----------------------------------------------------------------------------

function actionCreate(PDO $pdo, array $user, array $body): array
{
    $fields = validateFields($pdo, $body, true);
    $row = array_merge([
        'severity' => 'medium', 'status' => 'pending', 'type' => 'other', 'victim_count' => 0,
        'victim_condition' => 'unknown', 'latitude' => null, 'longitude' => null, 'reporter' => '',
        'assigned_unit' => null,
    ], $fields);
    checkRow($row);
    $by = actorName($user);
    $reason = text($body['last_change_reason'] ?? '', 'Reason', 255, false);
    return ['id' => insertIncident($pdo, $row, $by, $reason, null)];
}

/** Insert one incident (+ timeline, optional first note) with the next INC-n id. Returns the id. */
function insertIncident(PDO $pdo, array $row, string $by, string $reason, ?string $note): string
{
    $pdo->beginTransaction();
    try {
        $seq = (int) $pdo->query("SELECT value FROM app_state WHERE name = 'incident_seq' FOR UPDATE")->fetchColumn();
        $max = (int) $pdo->query('SELECT COALESCE(MAX(CAST(SUBSTRING(id, 5) AS UNSIGNED)), 100) FROM incidents')->fetchColumn();
        $next = max($seq, $max, 100) + 1;
        $id = 'INC-' . $next;
        $pdo->prepare("UPDATE app_state SET value = ? WHERE name = 'incident_seq'")->execute([$next]);

        $now = nowDb();
        $row['id'] = $id;
        $row['created_at'] = $now;
        $row['updated_at'] = $now;
        $cols = array_keys($row);
        $sql = 'INSERT INTO incidents (' . implode(', ', $cols) . ') VALUES ('
            . implode(', ', array_fill(0, count($cols), '?')) . ')';
        $pdo->prepare($sql)->execute(array_values($row));

        addTimeline($pdo, $id, null, 'pending', $by, 'Incident created', $now);
        if ($row['status'] !== 'pending') {
            $why = $reason !== '' ? $reason : ($row['assigned_unit'] ? 'Assigned to ' . $row['assigned_unit'] : '');
            addTimeline($pdo, $id, 'pending', $row['status'], $by, $why, $now);
        }
        if ($note !== null && $note !== '') {
            $pdo->prepare('INSERT INTO incident_notes (id, incident_id, text, author, created_at) VALUES (?, ?, ?, ?, ?)')
                ->execute([uuid4(), $id, $note, $by, $now]);
        }
        bumpVersion($pdo);
        $pdo->commit();
    } catch (Throwable $e) {
        $pdo->rollBack();
        throw $e;
    }
    return $id;
}

function actionUpdate(PDO $pdo, array $user, string $id, array $body): array
{
    $fields = validateFields($pdo, $body, false);
    $by = actorName($user);
    $reason = text($body['last_change_reason'] ?? '', 'Reason', 255, false);

    $pdo->beginTransaction();
    try {
        $st = $pdo->prepare('SELECT * FROM incidents WHERE id = ? FOR UPDATE');
        $st->execute([$id]);
        $old = $st->fetch();
        if (!$old) {
            throw new ApiError("Incident $id not found.", 404);
        }
        $new = array_merge($old, $fields);
        if ($user['role'] === 'responder') {
            checkResponderUpdate($user, $old, $fields);
        }
        checkRow($new);

        if ($fields) {
            $now = nowDb();
            $fields['updated_at'] = $now;
            $sets = implode(', ', array_map(static fn ($c) => "$c = ?", array_keys($fields)));
            $pdo->prepare("UPDATE incidents SET $sets WHERE id = ?")->execute([...array_values($fields), $id]);

            $statusChanged = $new['status'] !== $old['status'];
            $unitChanged = $new['assigned_unit'] !== $old['assigned_unit'];
            if ($statusChanged || $unitChanged) {
                if ($reason === '' && $unitChanged) {
                    $reason = 'Reassigned ' . ($old['assigned_unit'] ?? 'Unassigned') . ' → ' . ($new['assigned_unit'] ?? 'Unassigned');
                }
                addTimeline($pdo, $id, $old['status'], $new['status'], $by, $reason, $now);
            }
            bumpVersion($pdo);
        }
        $pdo->commit();
    } catch (Throwable $e) {
        $pdo->rollBack();
        throw $e;
    }
    return ['ok' => true];
}

/** Responder self-assigns their unit to an incoming (pending, unassigned) emergency. */
function actionClaim(PDO $pdo, array $user, string $id): array
{
    if ($user['role'] !== 'responder' || !$user['unit_name']) {
        throw new ApiError('Only responders with a unit can claim an incident.', 403);
    }
    $unit = $user['unit_name'];
    $pdo->beginTransaction();
    try {
        $st = $pdo->prepare('SELECT * FROM incidents WHERE id = ? FOR UPDATE');
        $st->execute([$id]);
        $inc = $st->fetch();
        if (!$inc) {
            throw new ApiError("Incident $id not found.", 404);
        }
        if ($inc['assigned_unit'] !== null) {
            $who = $inc['assigned_unit'] === $unit ? 'your unit' : $inc['assigned_unit'];
            throw new ApiError("$id is already assigned to $who.", 409);
        }
        if ($inc['status'] !== 'pending') {
            throw new ApiError("$id is no longer waiting for a responder.", 409);
        }
        $now = nowDb();
        $pdo->prepare("UPDATE incidents SET assigned_unit = ?, status = 'assigned', updated_at = ? WHERE id = ?")
            ->execute([$unit, $now, $id]);
        addTimeline($pdo, $id, 'pending', 'assigned', actorName($user), "Claimed by $unit (self-dispatch)", $now);
        bumpVersion($pdo);
        $pdo->commit();
    } catch (Throwable $e) {
        $pdo->rollBack();
        throw $e;
    }
    return ['ok' => true, 'id' => $id, 'unit' => $unit];
}

function actionDelete(PDO $pdo, string $id): array
{
    $st = $pdo->prepare('DELETE FROM incidents WHERE id = ?');
    $st->execute([$id]);
    if ($st->rowCount() === 0) {
        throw new ApiError("Incident $id not found.", 404);
    }
    bumpVersion($pdo);
    return ['ok' => true];
}

function actionNote(PDO $pdo, array $user, string $id, array $body): array
{
    $textValue = text($body['text'] ?? null, 'Note text', 5000, true);
    $author = actorName($user);
    $st = $pdo->prepare('SELECT id, assigned_unit, reporter_user_id, status FROM incidents WHERE id = ?');
    $st->execute([$id]);
    $incident = $st->fetch();
    if (!$incident || ($user['role'] === 'resident' && (int) $incident['reporter_user_id'] !== (int) $user['id'])) {
        throw new ApiError("Incident $id not found.", 404);
    }
    if ($user['role'] === 'resident' && $incident['status'] === 'resolved') {
        throw new ApiError("$id is already resolved.", 409);
    }
    if ($user['role'] === 'responder' && $incident['assigned_unit'] !== $user['unit_name']) {
        throw new ApiError("Only the assigned unit can add notes to $id.", 403);
    }
    $noteId = uuid4();
    $pdo->prepare('INSERT INTO incident_notes (id, incident_id, text, author, created_at) VALUES (?, ?, ?, ?, ?)')
        ->execute([$noteId, $id, $textValue, $author, nowDb()]);
    bumpVersion($pdo);
    return ['id' => $noteId];
}

// -----------------------------------------------------------------------------
// Residents: report an emergency, track own reports
// -----------------------------------------------------------------------------

const TYPE_LABELS = ['flood' => 'Flood', 'fire' => 'Fire', 'earthquake' => 'Earthquake', 'landslide' => 'Landslide',
    'typhoon' => 'Typhoon', 'road_obstruction' => 'Road obstruction', 'medical' => 'Medical emergency',
    'structural_collapse' => 'Structural collapse', 'other' => 'Emergency'];

function actionReportEmergency(PDO $pdo, array $user, array $body): array
{
    $lat = number($body['lat'] ?? null, 'Latitude', -90, 90);
    $lng = number($body['lng'] ?? null, 'Longitude', -180, 180);
    if ($lat === null || $lng === null) {
        throw new ApiError('Your location is required. Allow GPS, or tap the map to pin where you are.');
    }
    $type = oneOf($body['type'] ?? 'other', INCIDENT_TYPES, 'incident type');
    $severity = oneOf($body['severity'] ?? 'high', SEVERITIES, 'severity');
    $victims = victimCount($body['victim_count'] ?? 1);
    $condition = oneOf($body['victim_condition'] ?? 'unknown', VICTIM_CONDITIONS, 'victim condition');
    $details = text($body['details'] ?? '', 'Details', 2000, false);
    $location = text($body['location'] ?? '', 'Location', 255, false);
    if ($location === '') {
        $location = sprintf('GPS %.5f, %.5f', $lat, $lng);
    }

    // Simple anti-spam: one new report per 30 s, at most 3 open reports per resident.
    $st = $pdo->prepare("SELECT COUNT(*) AS open_count, MAX(created_at) AS last_at FROM incidents
                         WHERE reporter_user_id = ? AND status <> 'resolved'");
    $st->execute([(int) $user['id']]);
    $mine = $st->fetch();
    if ((int) $mine['open_count'] >= 3) {
        throw new ApiError('You already have 3 open reports. Dispatch is working on them.', 429);
    }
    $st = $pdo->prepare('SELECT MAX(created_at) FROM incidents WHERE reporter_user_id = ?');
    $st->execute([(int) $user['id']]);
    $last = $st->fetchColumn();
    if ($last && strtotime($last . ' UTC') > time() - 30) {
        throw new ApiError('Report sent a moment ago. Wait 30 seconds before sending another.', 429);
    }

    $row = [
        'title' => TYPE_LABELS[$type] . ' reported by ' . $user['full_name'],
        'location' => $location,
        'severity' => $severity,
        'status' => 'pending',
        'type' => $type,
        'victim_count' => $victims,
        'victim_condition' => $condition,
        'latitude' => $lat,
        'longitude' => $lng,
        'reporter' => $user['full_name'] . ' (resident app)',
        'assigned_unit' => null,
        'reporter_user_id' => (int) $user['id'],
    ];
    checkRow($row);
    $by = actorName($user);
    $id = insertIncident($pdo, $row, $by, 'Reported from the resident app', $details !== '' ? $details : null);
    return ['id' => $id];
}

/** The resident's own reports (newest first), each with the assigned unit's live position while active. */
function actionMyReports(PDO $pdo, array $user): array
{
    $st = $pdo->prepare('SELECT id FROM incidents WHERE reporter_user_id = ?
                         ORDER BY created_at DESC, CAST(SUBSTRING(id, 5) AS UNSIGNED) DESC LIMIT 20');
    $st->execute([(int) $user['id']]);
    $ids = $st->fetchAll(PDO::FETCH_COLUMN);
    $units = [];
    foreach (loadUnits($pdo) as $u) {
        $units[$u['name']] = $u;
    }
    $centers = [];
    foreach ($pdo->query('SELECT id, name, address, lat, lng, status FROM evacuation_centers')->fetchAll() as $c) {
        $centers[(int) $c['id']] = ['id' => (int) $c['id'], 'name' => $c['name'], 'address' => $c['address'],
            'lat' => (float) $c['lat'], 'lng' => (float) $c['lng'], 'status' => $c['status']];
    }
    $reports = [];
    foreach ($ids as $id) {
        $list = loadIncidents($pdo, $id);
        if (!$list) {
            continue;
        }
        $inc = $list[0];
        $unit = $inc['assigned_unit'] ? ($units[$inc['assigned_unit']] ?? null) : null;
        $active = in_array($inc['status'], ACTIVE_STATUSES, true);
        $inc['responder'] = $unit ? [
            'unit' => $unit['name'],
            'callsign' => $unit['callsign'],
            'unit_type' => $unit['unit_type'],
            // Live position only while the unit is working this report.
            'lat' => $active ? $unit['lat'] : null,
            'lng' => $active ? $unit['lng'] : null,
            'location_source' => $active ? $unit['location_source'] : null,
            'location_updated_at' => $active ? $unit['location_updated_at'] : null,
        ] : null;
        $inc['evac_center'] = $inc['target_evac_center_id'] ? ($centers[$inc['target_evac_center_id']] ?? null) : null;
        $reports[] = $inc;
    }
    return ['reports' => $reports];
}

// -----------------------------------------------------------------------------
// Router
// -----------------------------------------------------------------------------

try {
    $action = (string) ($_GET['action'] ?? '');
    $route = $method . ' ' . $action;

    // Writes must be JSON: a plain HTML form on another site cannot send that (simple CSRF guard).
    if (in_array($method, ['POST', 'PATCH'], true)
        && stripos((string) ($_SERVER['CONTENT_TYPE'] ?? ''), 'application/json') !== 0) {
        throw new ApiError('Send JSON with Content-Type: application/json.', 415);
    }

    // Read-only requests release the session lock at once so polling never blocks other requests.
    $writesSession = in_array($route, ['POST login', 'POST logout'], true);
    $pdo = connectDb($config);
    if (!$writesSession) {
        $user = currentUser($pdo);
        session_write_close();
    }

    switch ($route) {
        // --- public ---------------------------------------------------------
        case 'GET health':
            send([
                'ok' => true,
                'database' => 'mysql',
                'server' => (string) $pdo->query('SELECT VERSION()')->fetchColumn(),
            ]);
            break;
        case 'POST login':
            send(actionLogin($pdo, readBody()));
            break;
        case 'POST logout':
            send(actionLogout());
            break;
        case 'GET me':
            send(['user' => $user ? publicUser($user) : null]);
            break;

        // --- any logged-in user ---------------------------------------------
        case 'GET version':
            requireUser($pdo);
            send(['version' => dataVersion($pdo)]);
            break;
        case 'GET list':
        case 'GET snapshot':
            requireUser($pdo, ['admin', 'responder']);
            send(['incidents' => filterList(loadIncidents($pdo)), 'units' => loadUnitsWithStatus($pdo), 'version' => dataVersion($pdo)]);
            break;
        case 'GET read':
        case 'GET incident':
            requireUser($pdo, ['admin', 'responder']);
            $list = loadIncidents($pdo, requireId());
            if (!$list) {
                throw new ApiError('Incident not found.', 404);
            }
            send(['incident' => $list[0]]);
            break;
        case 'GET status_timeline':
            requireUser($pdo, ['admin', 'responder']);
            $list = loadIncidents($pdo, requireId());
            if (!$list) {
                throw new ApiError('Incident not found.', 404);
            }
            send(['timeline' => $list[0]['status_timeline']]);
            break;
        case 'GET list_units':
            requireUser($pdo, ['admin', 'responder']);
            send(['units' => loadUnitsWithStatus($pdo)]);
            break;
        case 'PATCH update':
        case 'POST update':
            send(actionUpdate($pdo, requireUser($pdo, ['admin', 'responder']), requireId(), readBody()));
            break;
        case 'POST claim_incident':
            send(actionClaim($pdo, requireUser($pdo, ['responder']), requireId()));
            break;
        case 'POST add_note':
        case 'POST note':
            send(actionNote($pdo, requireUser($pdo), requireId(), readBody()), 201);
            break;

        case 'POST update_location':
            send(actionUpdateLocation($pdo, requireUser($pdo), readBody())); // checks: responders with a unit only
            break;
        case 'GET evacuation_centers':
            requireUser($pdo, ['admin', 'responder']);
            send(['centers' => loadCenters($pdo)]);
            break;
        case 'POST assign_evac_center':
            send(actionAssignEvacCenter($pdo, requireUser($pdo, ['admin', 'responder']), requireId(), readBody()));
            break;

        // --- residents --------------------------------------------------------
        case 'POST report_emergency':
            send(actionReportEmergency($pdo, requireUser($pdo, ['resident']), readBody()), 201);
            break;
        case 'GET my_reports':
            send(actionMyReports($pdo, requireUser($pdo, ['resident'])));
            break;

        // --- admin only -----------------------------------------------------
        case 'POST create':
            send(actionCreate($pdo, requireUser($pdo, ['admin']), readBody()), 201);
            break;
        case 'DELETE delete':
        case 'POST delete':
            requireUser($pdo, ['admin']);
            send(actionDelete($pdo, requireId()));
            break;

        default:
            throw new ApiError("Unknown action '$action' for $method.", 404);
    }
} catch (ApiError $e) {
    send(['error' => $e->getMessage()], $e->status);
} catch (PDOException $e) {
    $code = (string) $e->getCode();
    // 23000 = constraint violation, HY000/4025 = CHECK constraint (MariaDB)
    if ($code === '23000' || strpos($e->getMessage(), 'CONSTRAINT') !== false) {
        send(['error' => 'The database rejected this change: ' . $e->getMessage()], 400);
    }
    send(['error' => 'Database error: ' . $e->getMessage()], 500);
} catch (Throwable $e) {
    send(['error' => 'Server error: ' . $e->getMessage()], 500);
}
