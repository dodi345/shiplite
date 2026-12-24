<?php

use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Route;

Route::get('/', function () {
    return view('welcome');
});

// Added for the test: the database as it answers now. The session of the visitor is in it too.
$data = fn () => [
    'server' => DB::selectOne('SELECT VERSION() AS version')->version,
    'name' => DB::getDatabaseName(),
    'notes' => DB::table('notes')->orderBy('id')->pluck('text'),
];
Route::get('/data', $data);
Route::get('/add/{text}', function (string $text) use ($data) {
    DB::table('notes')->insert(['text' => $text]);

    return $data();
});
