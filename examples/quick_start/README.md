# Quick start app

The finished app of the [quick start](https://node.sqlane.com/quick-start), on Drizzle and PostgreSQL. An order and the
job that sends its receipt commit in one transaction, and a worker runs the job after the commit. CI runs this app on
every change.

The quick start explains each file, in the order of its steps, and shows what each command prints. It needs Node.js
and Docker ([requirements](https://node.sqlane.com/quick-start#requirements)).

```sh
npx degit sqlane/sqlane-node/examples/quick_start sqlane-quick-start
cd sqlane-quick-start
docker compose up --detach --wait
npm install
npm run migrate
npm start
```

This command gets the app of `main`, which may use an API that is not on npm yet. For the app of a release, add its
tag to the path: `npx degit sqlane/sqlane-node/examples/quick_start#v12.0.1 sqlane-quick-start`. The quick start on
the website gets the app of the release that it documents.
