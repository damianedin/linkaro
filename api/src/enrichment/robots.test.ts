import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPathAllowed } from './robots.js';

test('missing or empty robots.txt allows everything', () => {
  assert.equal(isPathAllowed(null, '/contact'), true);
  assert.equal(isPathAllowed('', '/contact'), true);
});

test('wildcard group disallows matching prefixes', () => {
  const robots = 'User-agent: *\nDisallow: /private/\nDisallow: /contact';
  assert.equal(isPathAllowed(robots, '/private/x'), false);
  assert.equal(isPathAllowed(robots, '/contact-us'), false);
  assert.equal(isPathAllowed(robots, '/about'), true);
});

test('a specific group for our token takes precedence over the wildcard group', () => {
  const robots = 'User-agent: *\nDisallow: /\n\nUser-agent: placeholder-bot-ua\nAllow: /\n';
  assert.equal(isPathAllowed(robots, '/contact'), true);
});

test('longest match wins and Allow beats Disallow on a tie', () => {
  const robots = 'User-agent: *\nDisallow: /team\nAllow: /team/public';
  assert.equal(isPathAllowed(robots, '/team/public/ceo'), true);
  assert.equal(isPathAllowed(robots, '/team/internal'), false);
});

test('comments, empty Disallow and wildcard patterns are handled', () => {
  const robots = '# comment\nUser-agent: *\nDisallow:\nDisallow: /*.pdf$ # files';
  assert.equal(isPathAllowed(robots, '/brochure.pdf'), false);
  assert.equal(isPathAllowed(robots, '/brochure.pdf?x=1'), true);
  assert.equal(isPathAllowed(robots, '/contact'), true);
});
