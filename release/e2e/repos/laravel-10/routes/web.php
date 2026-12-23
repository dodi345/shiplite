<?php

use Illuminate\Http\Request;
use Illuminate\Support\Facades\Route;

Route::get('/', function () {
    return view('welcome');
});

// Added for the test: what the app knows about its visitor.
Route::get('/visitor', function (Request $request) {
    return [
        'link' => url('/x'),
        'address' => $request->server('REMOTE_ADDR'),
        'ip' => $request->ip(),
        'visits' => $request->session()->increment('visits'),
    ];
});
