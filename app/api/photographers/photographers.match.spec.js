const { expectNoSideEffects, loadInitialState } = require('../../../spec/expectations/side-effects');
const { getExpectedPhotographer } = require('../../../spec/expectations/photographers');
const { createPhotographer } = require('../../../spec/fixtures/photographers');
const { createUser, generateJwtFor } = require('../../../spec/fixtures/users');
const { freeze, testHttpRequest } = require('../../../spec/utils/api');
const { resetDatabase } = require('../../../spec/utils/db');
const { setUpGlobalHooks } = require('../../../spec/utils/hooks');
const { ensureTranslation } = require('../../../spec/utils/i18n');
const { expect } = require('../../../spec/utils/chai');
const { createApplicationWithMocks } = require('../../../spec/utils/mocks');

// This should be in every integration test file.
setUpGlobalHooks();

describe('POST /photographers/match', () => {
  let app;
  let baseRequest;

  beforeEach(async () => {
    await resetDatabase();

    ({ app } = createApplicationWithMocks());

    baseRequest = freeze({
      method: 'POST',
      path: '/photographers/match',
      body: {
        names: ['Amel Bent']
      }
    });
  });

  it('does not authorize a guest to match photographers', async () => {
    const initialState = await loadInitialState();

    const req = baseRequest;
    expect(req).to.matchRequestDocumentation();

    const res = await testHttpRequest(app, req);

    expect(res)
      .to.have.status(401)
      .and.have.httpProblemDetailsBody({
        type: 'https://httpstatuses.com/401',
        title: 'Unauthorized',
        status: 401,
        detail: ensureTranslation('auth.error.generalServerAuth')
      })
      .and.to.matchResponseDocumentation();

    await expectNoSideEffects(app, initialState);
  });

  it('does not authorize a volunteer to match photographers', async () => {
    const volunteer = await createUser({ roles: [ 'volunteer' ] });
    const token = await generateJwtFor(volunteer);
    const initialState = await loadInitialState();

    const req = {
      ...baseRequest,
      headers: {
        Authorization: `Bearer ${token}`
      }
    };
    expect(req).to.matchRequestDocumentation();

    const res = await testHttpRequest(app, req);

    expect(res)
      .to.have.status(403)
      .and.have.httpProblemDetailsBody({
        type: 'https://httpstatuses.com/403',
        title: 'Forbidden',
        status: 403,
        detail: ensureTranslation('general.accessForbidden')
      })
      .and.to.matchResponseDocumentation();

    await expectNoSideEffects(app, initialState);
  });

  describe('with default fixtures', () => {
    let token;
    let amel, amelHomonym, bentley, studio, studioMember, helene, percent;
    let initialState;

    beforeEach(async () => {
      const ownerAdmin = await createUser({ roles: [ 'owner_admin' ] });
      token = await generateJwtFor(ownerAdmin);

      amel = await createPhotographer({ first_name: 'Amel', last_name: 'Bent', company: null });
      amelHomonym = await createPhotographer({ first_name: 'Amel', last_name: 'Bent', company: null });
      bentley = await createPhotographer({ first_name: 'Robert', last_name: 'Bentley', company: null });
      studio = await createPhotographer({ first_name: null, last_name: null, company: 'Photo Elysée' });
      studioMember = await createPhotographer({ first_name: 'Jean', last_name: 'Martin', company: 'Studio Lumière' });
      helene = await createPhotographer({ first_name: 'Hélène', last_name: 'Müller', company: null });
      percent = await createPhotographer({ first_name: 'Cent', last_name: '100%', company: null });

      initialState = await loadInitialState();
    });

    // documented: false for requests that are invalid on purpose (422)
    const match = async (names, { documented = true } = {}) => {
      const req = {
        ...baseRequest,
        headers: {
          Authorization: `Bearer ${token}`
        },
        body: { names }
      };
      if (documented) expect(req).to.matchRequestDocumentation();
      return testHttpRequest(app, req);
    };

    ['owner_admin', 'super_admin'].forEach(role => {
      it(`matches a full name for a ${role}`, async () => {
        const user = await createUser({ roles: [ role ] });
        token = await generateJwtFor(user);
        initialState = await loadInitialState();

        const res = await match(['Amel Bent']);

        expect(res)
          .to.have.status(200)
          .and.have.jsonBody([
            {
              query: 'Amel Bent',
              exact: [getExpectedPhotographer(amel), getExpectedPhotographer(amelHomonym)],
              suggestions: []
            }
          ])
          .and.to.matchResponseDocumentation();

        await expectNoSideEffects(app, initialState);
      });
    });

    it('matches names in any order, ignoring case, commas and extra spaces', async () => {
      const res = await match(['bent amel', 'Bent, Amel', '  AMEL   bent ']);

      expect(res).to.have.status(200).and.to.matchResponseDocumentation();
      for (const result of res.body) {
        expect(result.exact.map(p => p.id)).to.eql([amel.id, amelHomonym.id]);
      }

      await expectNoSideEffects(app, initialState);
    });

    it('matches a first name with an initial and a hyphenated last name', async () => {
      const kern = await createPhotographer({ first_name: 'Richard J.', last_name: 'Kern-Luftbild', company: null });

      const res = await match([ 'Richard J. Kern-Luftbild', 'Kern-Luftbild Richard J.' ]);

      expect(res).to.have.status(200).and.to.matchResponseDocumentation();
      expect(res.body.map(result => result.exact.map(p => p.id))).to.eql([ [ kern.id ], [ kern.id ] ]);
    });

    it('matches a company alone or with the first and last name', async () => {
      const res = await match(['Photo Elysée', 'Jean Martin, Studio Lumière', 'Studio Lumière']);

      expect(res).to.have.status(200).and.to.matchResponseDocumentation();
      expect(res.body.map(result => result.exact.map(p => p.id))).to.eql([
        [studio.id],
        [studioMember.id],
        [studioMember.id]
      ]);

      await expectNoSideEffects(app, initialState);
    });

    it('returns suggestions when the name is only partly known', async () => {
      const res = await match(['Bent']);

      expect(res)
        .to.have.status(200)
        .and.have.jsonBody([
          {
            query: 'Bent',
            exact: [],
            suggestions: [
              getExpectedPhotographer(amel),
              getExpectedPhotographer(amelHomonym),
              getExpectedPhotographer(bentley)
            ]
          }
        ])
        .and.to.matchResponseDocumentation();

      await expectNoSideEffects(app, initialState);
    });

    it('is accent sensitive', async () => {
      const res = await match(['Helene Muller', 'Hélène Müller']);

      expect(res).to.have.status(200).and.to.matchResponseDocumentation();
      expect(res.body[0]).to.eql({ query: 'Helene Muller', exact: [], suggestions: [] });
      expect(res.body[1].exact.map(p => p.id)).to.eql([helene.id]);

      await expectNoSideEffects(app, initialState);
    });

    it('returns empty results for unknown names, and treats LIKE wildcards literally', async () => {
      const res = await match(['Inconnu Total', '%', '100%']);

      expect(res).to.have.status(200).and.to.matchResponseDocumentation();
      expect(res.body[0]).to.eql({ query: 'Inconnu Total', exact: [], suggestions: [] });
      expect(res.body[1].exact).to.eql([]);
      expect(res.body[1].suggestions.map(p => p.id)).to.eql([percent.id]);
      expect(res.body[2].suggestions.map(p => p.id)).to.eql([percent.id]);

      await expectNoSideEffects(app, initialState);
    });

    it('does not accept an empty list of names', async () => {
      const res = await match([], { documented: false });

      expect(res)
        .to.have.status(422)
        .and.to.matchResponseDocumentation();

      await expectNoSideEffects(app, initialState);
    });

    it('does not accept more than 100 names', async () => {
      const res = await match(Array.from({ length: 101 }, (_, i) => `Nom ${i}`), { documented: false });

      expect(res)
        .to.have.status(422)
        .and.to.matchResponseDocumentation();

      await expectNoSideEffects(app, initialState);
    });
  });
});
