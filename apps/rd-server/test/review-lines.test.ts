import { expect, it } from 'vitest';
import { reviewLineIndex } from '../src/review-lines';

it('only accepts RIGHT-side lines present in complete diff hunks',()=>{
  const patch='@@ -1,3 +1,2 @@\n same\n-old\n-deleted\n+new\n@@ -18 +17 @@ function check\n-a\n+b\n\\ No newline at end of file';
  const has=reviewLineIndex([{path:'src/a',patch,truncated:false}]);
  for(const n of [1,2,17]) expect(has('src/a',n)).toBe(true);
  for(const n of [-1,0,3,16,18]) expect(has('src/a',n)).toBe(false);
  expect(has('README.md',1)).toBe(false);
  expect(reviewLineIndex([{path:'p',patch,truncated:true}])('p',1)).toBe(false);
  expect(reviewLineIndex([{path:'p',patch:'@@ -0,0 +1,2 @@\n+one',truncated:false}])('p',1)).toBe(false);
  expect(reviewLineIndex([{path:'p',patch:'@@ -3,2 +2,0 @@\n-a\n-b',truncated:false}])('p',2)).toBe(false);
});
