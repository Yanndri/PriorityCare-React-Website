<?php
/**
 * PriorityCare: database settings for the PHP API.
 *
 * The values below are XAMPP's defaults (user "root", no password).
 * If you set a MySQL password in XAMPP, put it in 'pass'.
 */
return [
    'host'    => '127.0.0.1',
    'port'    => 3306,
    'user'    => 'root',
    'pass'    => '',
    'dbname'  => 'prioritycare',

    // Create the database from ../database/schema.sql on the first request if it doesn't exist yet.
    'auto_install' => true,

    // Leave false. The pages are served by the same Apache as the API, so they don't need CORS.
    // Turning it on lets pages from other addresses call the API with the user's login.
    'allow_cors' => false,
];
