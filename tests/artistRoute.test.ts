import { describe, expect, it } from 'vitest';
import { createMemoryHistory, createRouter } from 'vue-router';

import routes from '@/router/other';

describe('artist detail routing (#790)', () => {
  it('keeps the artist ID with the cached page when another artist becomes active', async () => {
    const artist = routes.find((route) => route.name === 'artistDetail')!;
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ ...artist, component: { render: () => null } }]
    });

    await router.push('/artist/detail/11');
    await router.push('/artist/detail/22');
    const page = router.currentRoute.value;
    const props = page.matched[0].props.default;
    if (typeof props !== 'function') throw new Error('Expected artist route props');
    const cached = props(page);

    await router.push('/artist/detail/11');
    expect(cached).toMatchObject({ key: '22', artistId: 22 });
    expect(props(router.currentRoute.value)).toMatchObject({ key: '11', artistId: 11 });
  });
});
