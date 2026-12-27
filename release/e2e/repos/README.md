# Example projects for release/e2e-github.sh, e2e-database.sh and e2e-monorepo.sh

The test turns each folder into a repository, as a user would have it before connecting it to Shiplite: a common starter
project without `deploy.json`. Versions are pinned with lock files. Nothing here is part of the release package.

| Folder | Origin | Licence |
|---|---|---|
| `astro/` | `examples/minimal` of [withastro/astro](https://github.com/withastro/astro), with `pnpm-lock.yaml` added | MIT |
| `express/` | output of [express-generator](https://github.com/expressjs/generator) (`--no-view`), newer dependencies, with `package-lock.json` added | MIT |
| `flask/` | the minimal application from the [Flask](https://github.com/pallets/flask) documentation, with `requirements.txt` added | BSD-3-Clause |
| `bun/` | the `bun` template of [honojs/starter](https://github.com/honojs/starter), with `@types/bun` pinned and `bun.lock` added | MIT, according to its README and package.json; the repository has no licence file |
| `go/`, `rust/`, `php-plain/` | written for this test. `php-plain/` is PHP without a framework and without `composer.json`; its upload page accepts every file, and `public/contoh.sql` lies in the public folder, both on purpose | the licence of this repository |
| `node-postgres/`, `laravel-mysql/` | for `release/e2e-database.sh`, written for this test. `laravel-mysql/` only has the files that differ from a new Laravel 12, which the test fetches like the ones below; its lock files are those of `laravel-12/` | the licence of this repository |
| `laravel/` (13), `laravel-12/`, `laravel-10/` | only the two lock files, made for this test, and for Laravel 10 `routes/web.php` with one more route. The project itself ([laravel/laravel](https://github.com/laravel/laravel), MIT) is fetched by commit id while the test runs | the lock files: the licence of this repository; `routes/web.php`: MIT, from Laravel |
| `codeigniter/` | the lock file, made for this test, and two files with one more route. The project itself ([codeigniter4/appstarter](https://github.com/codeigniter4/appstarter)) is fetched the same way | the lock file: the licence of this repository; the two files: MIT |
| `monorepo/` | for `release/e2e-monorepo.sh`, written for this test: `shop/` (Next.js and Laravel), `kasir/` (Flask that serves a Vite build), `catalog/` (npm workspace with a shared library) and `notes/` (Go and Vite). `shop/api/` only has `routes/web.php`; Laravel 13 is fetched and its lock files are those of `laravel/`. The other lock files were made for this test | the licence of this repository |

Dependencies are not included; they are downloaded during the test under their own licences.

**Laravel 10 gets no more security updates, and its lock file names packages with known vulnerabilities.** It is here because
people still have such apps, and it only ever runs on a server that is thrown away after the test. Do not use it for anything
else.

A dependency scanner (such as GitHub's Dependabot) reports this file: 38 advisories on 2026-12-24, for `laravel/framework`,
`nesbot/carbon` and `laravel/serializable-closure`. Dismiss alerts about `laravel-10/composer.lock`: the old versions are what
the test is about, nothing of it is in the release package, and there is no Laravel 10 without them. Alerts about any other
lock file here deserve a look.

A lock file is made with the PHP version its app runs with, in the image of the build machine (`release/e2e/runner`):
`composer update --no-install --no-scripts`, and `npm install --package-lock-only`. Laravel 10 also needs
`COMPOSER_NO_SECURITY_BLOCKING=1`, because Composer refuses packages with known vulnerabilities.

## Notices

### Astro

```
MIT License

Copyright (c) 2021 Fred K. Schott

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### express-generator

```
(The MIT License)

Copyright (c) 2009-2013 TJ Holowaychuk <tj@vision-media.ca>
Copyright (c) 2015-2018 Douglas Christopher Wilson <doug@somethingdoug.com>

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
'Software'), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED 'AS IS', WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

### Flask

```
Copyright 2010 Pallets

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

1.  Redistributions of source code must retain the above copyright
    notice, this list of conditions and the following disclaimer.

2.  Redistributions in binary form must reproduce the above copyright
    notice, this list of conditions and the following disclaimer in the
    documentation and/or other materials provided with the distribution.

3.  Neither the name of the copyright holder nor the names of its
    contributors may be used to endorse or promote products derived from
    this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A
PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED
TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR
PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF
LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING
NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

### CodeIgniter

```
The MIT License (MIT)

Copyright (c) 2014-2019 British Columbia Institute of Technology
Copyright (c) 2019-present CodeIgniter Foundation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

### Laravel

The project itself has no licence file; its README says MIT. This is the notice of `laravel/framework`.

```
The MIT License (MIT)

Copyright (c) Taylor Otwell

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

### Hono starter

`honojs/starter` names the MIT licence but gives no copyright line. The notice below is the one of
[honojs/hono](https://github.com/honojs/hono), from the same authors.

```
MIT License

Copyright (c) 2021 - present, Yusuke Wada and Hono contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
