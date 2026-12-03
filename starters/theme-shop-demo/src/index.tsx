import { shopHeroBlockConfig } from './ShopHeroBlock';

export { ShopHeroBlock } from './ShopHeroBlock';

export const PuckIntegration = {
  name: 'theme-shop-demo',
  components: {
    ShopHeroBlock: shopHeroBlockConfig,
  },
  categories: {
    shop: { title: 'Shop', components: ['ShopHeroBlock'] },
  },
};

export default PuckIntegration;
