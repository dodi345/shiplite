<?php

namespace App\Controllers;

class Home extends BaseController
{
    public function index(): string
    {
        return view('welcome_message');
    }

    // Added for the test: a session, which CodeIgniter keeps in writable/session.
    public function visits(): string
    {
        $visits = (session('visits') ?? 0) + 1;
        session()->set('visits', $visits);

        return (string) $visits;
    }
}
