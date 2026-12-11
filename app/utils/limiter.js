/**
 * Limits the number of tasks running at the same time: the others wait, in order.
 *
 * @param {number} max
 * @returns {function(function(): Promise): Promise} runs a task when a slot is free
 */
function createLimiter(max) {
  let active = 0;
  const waiting = [];

  const runNext = async () => {
    if (active >= max || !waiting.length) return;
    const { task, resolve, reject } = waiting.shift();
    active++;
    try {
      resolve(await task());
    } catch (err) {
      reject(err);
    } finally {
      active--;
      runNext();
    }
  };

  return task => new Promise((resolve, reject) => {
    waiting.push({ task, resolve, reject });
    runNext();
  });
}

module.exports = { createLimiter };
