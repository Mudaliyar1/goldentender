import { can, csrf, permit } from './security.js';
import { guard } from './traffic.js';
import { aboutMediaUpload } from './attachments.js';
import { aboutSectionMeta, deleteAboutMedia, loadAboutState, saveAboutState, uploadAboutMedia } from './about.js';
import { exploreSources, homeSectionMeta, loadExploreState, saveExploreState } from './explore.js';
import { loadServicesState, saveServicesState, serviceSectionMeta } from './services.js';
import { loadFaqState, saveFaqState } from './faq.js';
import { loadPricingState, savePricingState } from './pricing.js';

const sectionConfigs = [
  {
    key: 'explore',
    label: 'Explore opportunities',
    permission: 'explore',
    load: loadExploreState,
    save: saveExploreState,
    savedMessages: {
      published: 'Explore opportunities updated on the homepage.',
      draft: 'Explore opportunities draft saved.',
    },
  },
  {
    key: 'services',
    label: 'Services page',
    permission: 'services',
    load: loadServicesState,
    save: saveServicesState,
    savedMessages: {
      published: 'Services page published.',
      draft: 'Service draft saved.',
    },
  },
  {
    key: 'about',
    label: 'About page',
    permission: 'content',
    load: loadAboutState,
    save: saveAboutState,
    savedMessages: {
      published: 'About page published.',
      draft: 'About page draft saved.',
      'media-uploaded': 'Media uploaded for the About page.',
      'media-deleted': 'Media item deleted.',
    },
  },
  {
    key: 'faq',
    label: 'FAQ section',
    permission: 'content',
    load: loadFaqState,
    save: saveFaqState,
      savedMessages: {
        published: 'FAQ section updated on Homepage and Help page.',
        draft: 'FAQ draft saved.',
      },
  },
  {
    key: 'pricing',
    label: 'Pricing plans',
    permission: 'pricing',
    load: loadPricingState,
    save: savePricingState,
    savedMessages: {
      published: 'Pricing packages published on website and staff dashboards.',
      draft: 'Pricing packages draft saved.',
    },
  },
];

export function registerSectionRoutes(router) {
  const anyAccess = (req, res, next) => {
    if (sectionConfigs.some((cfg) => can(req.user, cfg.permission))) return next();
    return res.status(403).page('message', { title: 'Access unavailable', message: 'Your account cannot open Website sections.' });
  };

  function visibleTabs(user) {
    return sectionConfigs.filter((cfg) => can(user, cfg.permission));
  }

  function renderSection(res, { tabs, activeTab, state, actionUrl, saved = '', error = '', status = 200 }) {
    return res.status(status).page('admin-sections', {
      title: 'Website sections',
      tabs: tabs.map((item) => [item.key, item.label]),
      tab: activeTab,
      actionUrl,
      values: state.values,
      revision: state.revision,
      publishedAt: state.publishedAt,
      sectionError: error,
      saved,
      exploreSources,
      aboutMedia: state.media || [],
      homeSectionMeta: Object.fromEntries(homeSectionMeta.map(([k, title, desc]) => [k, { title, desc }])),
      serviceSectionMeta: Object.fromEntries(serviceSectionMeta.map(([k, title, desc]) => [k, { title, desc }])),
      aboutSectionMeta: Object.fromEntries(aboutSectionMeta.map(([k, title, desc]) => [k, { title, desc }])),
    });
  }

  router.get('/sections', anyAccess, async (req, res) => {
    const tabs = visibleTabs(req.user);
    const requested = typeof req.query.tab === 'string' ? req.query.tab : '';
    const active = tabs.find((item) => item.key === requested) || tabs[0];
    const state = await active.load();
    const savedKey = req.query.saved;
    const saved = active.savedMessages[savedKey] || '';
    return renderSection(res, {
      tabs,
      activeTab: active.key,
      state,
      actionUrl: `/admin/sections?tab=${active.key}`,
      saved,
    });
  });

  router.post('/sections', anyAccess, guard('STAFF_WRITE'), async (req, res) => {
    const tabs = visibleTabs(req.user);
    const requested = typeof req.body.tab === 'string' ? req.body.tab : (typeof req.query.tab === 'string' ? req.query.tab : '');
    const active = tabs.find((item) => item.key === requested);
    if (!active) {
      return res.status(403).page('message', { title: 'Access unavailable', message: 'Your account cannot edit this section.' });
    }
    const result = await active.save(req);
    if (!result.ok) {
      return renderSection(res, {
        tabs,
        activeTab: active.key,
        state: result.state,
        actionUrl: `/admin/sections?tab=${active.key}`,
        error: result.error,
        status: 422,
      });
    }
    return res.redirect(303, `/admin/sections?tab=${active.key}&saved=${result.publishing ? 'published' : 'draft'}`);
  });

  router.post('/sections/about/media', permit('content'), guard('UPLOAD'), aboutMediaUpload, csrf, async (req, res) => {
    try {
      await uploadAboutMedia(req);
      return res.redirect(303, '/admin/sections?tab=about&saved=media-uploaded');
    } catch (error) {
      if (error.status || error.attachmentError) {
        const tabs = visibleTabs(req.user);
        const state = await loadAboutState();
        return renderSection(res, {
          tabs,
          activeTab: 'about',
          state,
          actionUrl: '/admin/sections?tab=about',
          error: error.publicMessage || 'Upload a valid image or video file.',
          status: error.status || 422,
        });
      }
      throw error;
    }
  });
  router.post('/sections/about/media/:mediaId/delete', permit('content'), guard('STAFF_WRITE'), async (req, res) => {
    await deleteAboutMedia(req, req.params.mediaId);
    return res.redirect(303, '/admin/sections?tab=about&saved=media-deleted');
  });

  // Backwards-compatible aliases that render the unified tabbed Website sections editor.
  for (const key of ['explore', 'services', 'about', 'pricing']) {
    const cfg = sectionConfigs.find((item) => item.key === key);
    const access = permit(cfg.permission);
    router.get(`/${key}`, access, async (req, res) => {
      const tabs = visibleTabs(req.user);
      const state = await cfg.load();
      const saved = cfg.savedMessages[req.query.saved] || '';
      return renderSection(res, { tabs, activeTab: key, state, actionUrl: `/admin/${key}`, saved });
    });
    router.post(`/${key}`, access, guard('STAFF_WRITE'), async (req, res) => {
      const result = await cfg.save(req);
      if (!result.ok) {
        const tabs = visibleTabs(req.user);
        return renderSection(res, {
          tabs,
          activeTab: key,
          state: result.state,
          actionUrl: `/admin/${key}`,
          error: result.error,
          status: 422,
        });
      }
      return res.redirect(303, `/admin/${key}?saved=${result.publishing ? 'published' : 'draft'}`);
    });
  }
}
