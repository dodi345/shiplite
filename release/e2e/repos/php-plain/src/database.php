<?php
// The SQLite database of the guest book, in the folder data/.
function database(): PDO
{
    $database = new PDO('sqlite:' . __DIR__ . '/../data/guests.sqlite');
    $database->exec('CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, name TEXT NOT NULL, message TEXT NOT NULL)');
    return $database;
}
