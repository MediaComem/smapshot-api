const { expect } = require('../../spec/utils/chai');
const { createLimiter } = require('./image-sizes');

/** A task which ends when `finish` is called, and records when it runs */
function controlledTask(log, name) {
  let finish;
  const done = new Promise((resolve, reject) => { finish = { resolve, reject }; });
  const task = () => {
    log.push(`start ${name}`);
    return done.finally(() => log.push(`end ${name}`));
  };
  return { task, finish };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

describe('createLimiter', () => {
  it('runs at most `max` tasks at the same time, the others in order', async () => {
    const log = [];
    const limit = createLimiter(2);
    const [ a, b, c ] = [ 'a', 'b', 'c' ].map(name => controlledTask(log, name));

    const results = [ limit(a.task), limit(b.task), limit(c.task) ];
    await tick();
    expect(log).to.eql([ 'start a', 'start b' ]);

    b.finish.resolve('B');
    await tick();
    expect(log).to.eql([ 'start a', 'start b', 'end b', 'start c' ]);

    a.finish.resolve('A');
    c.finish.resolve('C');
    expect(await Promise.all(results)).to.eql([ 'A', 'B', 'C' ]);
  });

  it('a failed task rejects its own promise and frees its slot', async () => {
    const log = [];
    const limit = createLimiter(1);
    const [ a, b ] = [ 'a', 'b' ].map(name => controlledTask(log, name));

    const first = limit(a.task);
    const second = limit(b.task);
    a.finish.reject(new Error('failed'));
    b.finish.resolve('B');

    const error = await first.then(() => null, err => err);
    expect(error && error.message).to.equal('failed');
    expect(await second).to.equal('B');
  });
});
