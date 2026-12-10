import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectAts, mapGreenhouse, mapLever, mapAshby, mapWorkable, mapSmartRecruiters, mapRecruitee, mapWorkday } from '../src/adapters/ats.js';

test('detectAts recognises the common ATS hosts', () => {
  assert.deepEqual(detectAts(new URL('https://boards.greenhouse.io/acme')), {
    adapter: 'greenhouse',
    token: 'acme',
    listingUrl: 'https://boards.greenhouse.io/acme',
  });
  assert.equal(detectAts(new URL('https://job-boards.greenhouse.io/acme'))?.adapter, 'greenhouse');
  assert.equal(detectAts(new URL('https://jobs.lever.co/acme'))?.adapter, 'lever');
  assert.equal(detectAts(new URL('https://jobs.ashbyhq.com/acme'))?.adapter, 'ashby');
  assert.equal(detectAts(new URL('https://apply.workable.com/acme/'))?.adapter, 'workable');
  assert.equal(detectAts(new URL('https://acme.workable.com/'))?.adapter, 'workable');
  assert.equal(detectAts(new URL('https://careers.smartrecruiters.com/Acme'))?.adapter, 'smartrecruiters');
  assert.equal(detectAts(new URL('https://acme.recruitee.com/'))?.adapter, 'recruitee');
});

test('detectAts parses Workday tenants and sites', () => {
  const r = detectAts(new URL('https://acme.wd3.myworkdayjobs.com/en-US/External/job/Bangalore/Engineer_R-1'));
  assert.equal(r?.adapter, 'workday');
  assert.equal(r?.token, 'acme');
  assert.equal(r?.site, 'External');
});

test('detectAts leaves ordinary company sites alone', () => {
  assert.equal(detectAts(new URL('https://acme.com/careers')), null);
  assert.equal(detectAts(new URL('https://greenhouse.io/pricing')), null);
});

test('mapGreenhouse maps real payload shape', () => {
  const jobs = mapGreenhouse({
    jobs: [
      {
        id: 4051234,
        title: 'Backend Engineer',
        absolute_url: 'https://boards.greenhouse.io/acme/jobs/4051234',
        updated_at: '2026-12-01T08:12:33-05:00',
        location: { name: 'Bengaluru, India' },
        departments: [{ name: 'Engineering' }],
        content: '&lt;p&gt;Build things&lt;/p&gt;',
      },
    ],
  });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]?.title, 'Backend Engineer');
  assert.equal(jobs[0]?.externalId, '4051234');
  assert.equal(jobs[0]?.location, 'Bengaluru, India');
  assert.equal(jobs[0]?.department, 'Engineering');
  assert.equal(jobs[0]?.description, 'Build things');
  assert.equal(jobs[0]?.postedAt, '2026-12-01T13:12:33.000Z');
});

test('mapLever handles both the array and {data} shapes', () => {
  const payload = {
    id: 'abc-123',
    text: 'Platform Engineer',
    hostedUrl: 'https://jobs.lever.co/acme/abc-123',
    createdAt: 1764576000000,
    workplaceType: 'remote',
    categories: { location: 'Remote', team: 'Platform', commitment: 'Full-time' },
  };
  for (const shape of [payload as never, [payload] as never, { data: [payload] } as never].slice(1)) {
    const jobs = mapLever(shape as never);
    assert.equal(jobs[0]?.title, 'Platform Engineer');
    assert.equal(jobs[0]?.remote, true);
    assert.equal(jobs[0]?.employmentType, 'Full-time');
  }
});

test('mapAshby joins secondary locations and keeps compensation', () => {
  const jobs = mapAshby({
    jobs: [
      {
        id: 'a1',
        title: 'Data Engineer',
        location: 'Bengaluru',
        secondaryLocations: [{ location: 'Remote (India)' }],
        jobUrl: 'https://jobs.ashbyhq.com/acme/a1',
        department: 'Data',
        isRemote: false,
        publishedAt: '2026-12-03T00:00:00.000Z',
        compensation: { compensationTierSummary: '₹25L – ₹40L' },
      },
    ],
  });
  assert.equal(jobs[0]?.location, 'Bengaluru | Remote (India)');
  assert.equal(jobs[0]?.salary, '₹25L – ₹40L');
  assert.equal(jobs[0]?.postedAt, '2026-12-03T00:00:00.000Z');
});

test('mapWorkable builds a url when the API omits one', () => {
  const jobs = mapWorkable({ jobs: [{ shortcode: 'X1', title: 'QA Engineer', location: { city: 'Pune', country: 'India' } }] }, 'acme');
  assert.equal(jobs[0]?.url, 'https://apply.workable.com/acme/j/X1/');
  assert.equal(jobs[0]?.location, 'Pune, India');
});

test('mapSmartRecruiters maps ref and remote flag', () => {
  const jobs = mapSmartRecruiters(
    {
      content: [
        {
          id: '744',
          name: 'Frontend Developer',
          ref: 'https://jobs.smartrecruiters.com/Acme/744',
          releasedDate: '2026-11-30T09:00:00Z',
          location: { city: 'Hyderabad', country: 'India', remote: true },
          department: { label: 'Engineering' },
        },
      ],
    },
    'Acme',
  );
  assert.equal(jobs[0]?.url, 'https://jobs.smartrecruiters.com/Acme/744');
  assert.equal(jobs[0]?.remote, true);
  assert.equal(jobs[0]?.department, 'Engineering');
});

test('mapRecruitee maps offers', () => {
  const jobs = mapRecruitee(
    { offers: [{ id: 9, title: 'Support Engineer', careers_url: 'https://acme.recruitee.com/o/9', city: 'Noida', country_code: 'IN' }] },
    'acme',
  );
  assert.equal(jobs[0]?.location, 'Noida, IN');
  assert.equal(jobs[0]?.externalId, '9');
});

test('mapWorkday builds absolute urls from externalPath', () => {
  const jobs = mapWorkday(
    {
      jobPostings: [
        {
          title: 'SDE II',
          externalPath: '/en-US/External/job/Bangalore/SDE-II_R-100',
          locationsText: 'Bangalore, India',
          postedOn: 'Posted 3 Days Ago',
        },
      ],
    },
    'https://acme.wd3.myworkdayjobs.com',
  );
  assert.equal(jobs[0]?.url, 'https://acme.wd3.myworkdayjobs.com/en-US/External/job/Bangalore/SDE-II_R-100');
  assert.equal(jobs[0]?.externalId, 'SDE-II_R-100');
  assert.ok(jobs[0]?.postedAt);
});
