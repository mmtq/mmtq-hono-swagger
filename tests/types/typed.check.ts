import { Hono } from 'hono';
import { hc } from 'hono/client';
import { z } from 'zod';
import { typed } from '../../helpers/typed';

const User = z.object({ id: z.string(), age: z.number() });
const app = new Hono().get('/u', (c) => typed(c, User, { id: '1', age: 2 }))
  .get('/e', (c) => typed(c, z.object({ error: z.string() }), { error: 'x' }, 404));

// @ts-expect-error wrong data shape is rejected
new Hono().get('/bad', (c) => typed(c, User, { id: 1, age: 2 }));

const client = hc<typeof app>('http://x');
async function check() {
  const res = await client.u.$get();
  const data = await res.json();
  const id: string = data.id;
  const age: number = data.age;
  // @ts-expect-error property does not exist
  data.nope;
  return [id, age];
}
void check;
