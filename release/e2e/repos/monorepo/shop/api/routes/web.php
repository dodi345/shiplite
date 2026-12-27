<?php

use Illuminate\Http\Request;
use Illuminate\Support\Facades\Route;

// Under /api, because that is the part of the domain this app answers. In the "web" group on purpose: with a session and
// the CSRF check of Laravel.
Route::prefix('api')->group(function () {
    Route::get('/produk', fn () => ['nama' => 'Kopi']);
    Route::get('/token', fn () => ['token' => csrf_token()]);
    Route::post('/masuk', function (Request $request) {
        $request->session()->regenerate();
        $request->session()->put('nama', $request->string('nama')->toString());

        return ['alamat' => url('/api/saya')];
    });
    Route::get('/saya', fn (Request $request) => ['nama' => $request->session()->get('nama')]);
});
