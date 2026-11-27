import { Request, Response } from 'express';
import mongoose from 'mongoose';
import {
  CanonicalProduct,
  ProductVariant,
  InventoryItem,
  InventoryMovement,
  ProductCostHistory,
  ProductMapping,
  ChannelProduct,
  ChannelConnection,
} from '../../database/models';
import {
  ProductStatus,
  InventoryChangeType,
  MappingConfidence,
  ChannelType,
  ChannelStatus,
  ChannelProductStatus,
  SyncStatus,
  MappingStatus,
  NotificationSeverity,
  NotificationCategory,
} from '@multichannel/shared';
import { runInTransaction } from '../../database';
import { logger } from '../../utils/logger';
import { ShopifyService } from '../../services/shopify.service';
import { EbayService } from '../../services/ebay.service';
import { NotificationService } from '../../services/notification.service';

export class ProductsController {
  // GET /api/v1/products - List canonical products with pagination, search, and variant count
  static async list(req: Request, res: Response) {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const search = (req.query.search as string) || '';
      const status = req.query.status as string;

      const query: any = { organizationId: req.tenantId };

      if (status) {
        query.status = status;
      }

      if (search) {
        query.$or = [
          { title: { $regex: search, $options: 'i' } },
          { masterSku: { $regex: search, $options: 'i' } },
          { brand: { $regex: search, $options: 'i' } },
          { category: { $regex: search, $options: 'i' } },
        ];
      }

      const channelParam = (
        (req.query.channelType as string) ||
        (req.query.channel as string) ||
        ''
      )
        .toUpperCase()
        .trim();

      if (channelParam && channelParam !== 'ALL') {
        if (
          channelParam === 'ZERO_MAPPED' ||
          channelParam === 'UNMAPPED' ||
          channelParam === '0_MAPPED'
        ) {
          const mappedProductIds = await ProductMapping.distinct('canonicalProductId', {
            organizationId: req.tenantId,
            status: MappingStatus.MAPPED,
          });
          query._id = { $nin: mappedProductIds };
        } else {
          let resolvedChannelType = channelParam;
          if (
            channelParam === 'CUSTOM' ||
            channelParam === 'CUSTOM_WEBSITE' ||
            channelParam === 'CUSTOM_STORE'
          ) {
            resolvedChannelType = ChannelType.CUSTOM_STORE;
          } else if (channelParam === 'SHOPIFY') {
            resolvedChannelType = ChannelType.SHOPIFY;
          } else if (channelParam === 'EBAY') {
            resolvedChannelType = ChannelType.EBAY;
          }

          const mappedProductIds = await ProductMapping.distinct('canonicalProductId', {
            organizationId: req.tenantId,
            channelType: resolvedChannelType,
            status: MappingStatus.MAPPED,
          });
          query._id = { $in: mappedProductIds };
        }
      }

      const total = await CanonicalProduct.countDocuments(query);
      const products = await CanonicalProduct.find(query)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean();

      // Enrich with variants and mapping count
      const productIds = products.map((p) => p._id);
      const variants = await ProductVariant.find({
        canonicalProductId: { $in: productIds },
      }).lean();

      const variantIds = variants.map((v) => v._id);
      const inventoryItems = await InventoryItem.find({
        canonicalVariantId: { $in: variantIds },
      }).lean();

      const mappings = await ProductMapping.find({
        canonicalProductId: { $in: productIds },
      }).lean();

      const enrichedProducts = products.map((prod) => {
        const prodVariants = variants.filter(
          (v) => v.canonicalProductId.toString() === prod._id.toString()
        );
        const prodMappings = mappings.filter(
          (m) => m.canonicalProductId.toString() === prod._id.toString()
        );
        const mappedCount = prodMappings.filter(
          (m) => m.status === MappingStatus.MAPPED
        ).length;
        const unmappedCount = prodMappings.filter(
          (m) => m.status === MappingStatus.UNMAPPED
        ).length;
        const mappedChannels = Array.from(
          new Set(
            prodMappings
              .filter((m) => m.status === MappingStatus.MAPPED)
              .map((m) => m.channelType)
          )
        );

        const totalStock = prodVariants.reduce((sum, v) => {
          const inv = inventoryItems.find(
            (i) => i.canonicalVariantId.toString() === v._id.toString()
          );
          return sum + (inv?.trackedStock || 0);
        }, 0);

        return {
          ...prod,
          variants: prodVariants,
          mappedCount,
          unmappedCount,
          totalStock,
          mappedChannels,
        };
      });

      return res.json({
        success: true,
        data: enrichedProducts,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
      });
    } catch (error: any) {
      logger.error('Failed to list products:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to list products' },
      });
    }
  }

  // GET /api/v1/products/:id - Get single canonical product details with variants, inventory, and mapped channels
  static async getById(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const product = await CanonicalProduct.findOne({
        _id: id,
        organizationId: req.tenantId,
      }).lean();

      if (!product) {
        return res.status(404).json({
          success: false,
          error: { message: 'Product not found', code: 'NOT_FOUND' },
        });
      }

      const variants = await ProductVariant.find({
        canonicalProductId: product._id,
      }).lean();

      const variantIds = variants.map((v) => v._id);

      const inventoryItems = await InventoryItem.find({
        canonicalVariantId: { $in: variantIds },
      }).lean();

      const mappings = await ProductMapping.find({
        canonicalProductId: product._id,
      })
        .populate('channelConnectionId', 'name channelType')
        .populate('channelProductId')
        .lean();

      const enrichedVariants = variants.map((v) => {
        const inv = inventoryItems.find(
          (i) => i.canonicalVariantId.toString() === v._id.toString()
        );
        const variantMappings = mappings.filter(
          (m) => m.canonicalVariantId.toString() === v._id.toString()
        );
        return {
          ...v,
          inventory: inv || {
            trackedStock: 0,
            reservedStock: 0,
            safetyStock: 0,
            availableToAllocate: 0,
          },
          mappings: variantMappings,
        };
      });

      return res.json({
        success: true,
        data: {
          ...product,
          variants: enrichedVariants,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to fetch product' },
      });
    }
  }

  // POST /api/v1/products - Create a canonical product with variants and initial inventory
  static async create(req: Request, res: Response) {
    try {
      const {
        title,
        masterSku,
        description,
        brand,
        category,
        tags,
        images,
        defaultCostPrice,
        defaultRetailPrice,
        defaultShippingPrice,
        shippingCharge,
        variants,
      } = req.body;

      const masterShippingCharge = typeof shippingCharge === 'number' && !isNaN(shippingCharge) && shippingCharge > 0
        ? shippingCharge
        : (typeof defaultShippingPrice === 'number' && !isNaN(defaultShippingPrice) && defaultShippingPrice > 0
            ? defaultShippingPrice
            : (typeof req.body.shippingPrice === 'number' && !isNaN(req.body.shippingPrice) && req.body.shippingPrice > 0 ? req.body.shippingPrice : 0));

      // Duplicate masterSku check
      const existingProduct = await CanonicalProduct.findOne({
        organizationId: req.tenantId,
        masterSku: masterSku.toUpperCase().trim(),
      });

      if (existingProduct) {
        return res.status(409).json({
          success: false,
          error: {
            message: `Product with master SKU ${masterSku} already exists`,
            code: 'DUPLICATE_SKU',
          },
        });
      }

      const { product, createdVariants } = await runInTransaction(async (session) => {
        const opts = session ? { session } : {};

        const effectiveVariants = Array.isArray(variants) && variants.length > 0
          ? variants
          : [
              {
                sku: masterSku.toUpperCase().trim(),
                title: title || 'Standard',
                barcode: undefined,
                options: [{ name: 'Option', value: 'Default' }],
                costPrice: defaultCostPrice || 0,
                retailPrice: defaultRetailPrice || 0,
                shippingCharge: masterShippingCharge,
                initialStock: req.body.defaultInitialStock || 0,
              },
            ];

        // Create Canonical Product
        const [prod] = await CanonicalProduct.create(
          [
            {
              organizationId: req.tenantId,
              title,
              masterSku: masterSku.toUpperCase().trim(),
              description: description || '',
              brand: brand || '',
              category: category || '',
              tags: tags || [],
              images: images || [],
              defaultCostPrice: defaultCostPrice || 0,
              defaultRetailPrice: defaultRetailPrice || 0,
              shippingCharge: masterShippingCharge,
              totalVariants: effectiveVariants.length,
              status: ProductStatus.ACTIVE,
            },
          ],
          opts
        );

        // Create Variants and Initial Inventory
        const variantList: any[] = [];

        for (const v of effectiveVariants) {
          const variantShipping = typeof v.shippingCharge === 'number' && !isNaN(v.shippingCharge) && v.shippingCharge > 0
            ? v.shippingCharge
            : (typeof v.shippingPrice === 'number' && !isNaN(v.shippingPrice) && v.shippingPrice > 0
                ? v.shippingPrice
                : masterShippingCharge);

          const [variant] = await ProductVariant.create(
            [
              {
                organizationId: req.tenantId,
                canonicalProductId: prod._id,
                sku: v.sku.toUpperCase().trim(),
                barcode: v.barcode?.trim() || undefined,
                title: v.title || title,
                options: v.options || [],
                costPrice: v.costPrice ?? defaultCostPrice ?? 0,
                retailPrice: v.retailPrice ?? defaultRetailPrice ?? 0,
                shippingCharge: variantShipping,
                compareAtPrice: v.compareAtPrice,
                weight: v.weight,
                weightUnit: v.weightUnit || 'lb',
              },
            ],
            opts
          );

          // Cost History initial entry
          await ProductCostHistory.create(
            [
              {
                organizationId: req.tenantId,
                canonicalVariantId: variant._id,
                costPrice: variant.costPrice,
                effectiveFrom: new Date(),
                reason: 'Initial creation',
              },
            ],
            opts
          );

          // Initial Inventory record
          const initialStock = v.initialStock || 0;
          const [invItem] = await InventoryItem.create(
            [
              {
                organizationId: req.tenantId,
                canonicalVariantId: variant._id,
                sku: variant.sku,
                trackedStock: initialStock,
                reservedStock: 0,
                safetyStock: 0,
                availableToAllocate: initialStock,
                lowStockThreshold: 5,
                shippingCharge: variantShipping,
              },
            ],
            opts
          );

          if (initialStock > 0) {
            await InventoryMovement.create(
              [
                {
                  organizationId: req.tenantId,
                  canonicalVariantId: variant._id,
                  changeType: InventoryChangeType.RESTOCK,
                  quantityChanged: initialStock,
                  previousTrackedStock: 0,
                  newTrackedStock: initialStock,
                  reason: 'Initial stock intake upon product creation',
                  performedBy: req.user?.userId,
                },
              ],
              opts
            );
          }

          variantList.push({ ...variant.toObject(), inventory: invItem });
        }

        return { product: prod, createdVariants: variantList };
      });

      // Check for auto-mapping signals with existing unmapped channel products (exact SKU or Barcode)
      for (const variant of createdVariants) {
        const match = await ChannelProduct.findOne({
          organizationId: req.tenantId,
          sku: variant.sku,
        });

        if (match) {
          const alreadyMapped = await ProductMapping.findOne({
            organizationId: req.tenantId,
            channelProductId: match._id,
          });

          if (!alreadyMapped) {
            await ProductMapping.create({
              organizationId: req.tenantId,
              canonicalProductId: product._id,
              canonicalVariantId: variant._id,
              channelConnectionId: match.channelConnectionId,
              channelProductId: match._id,
              channelType: match.channelType,
              mappingConfidence: MappingConfidence.EXACT_SKU,
              syncPrice: true,
              syncInventory: true,
            });
            logger.info(`Auto-mapped variant SKU ${variant.sku} to channel product ${match._id}`);
          }
        }
      }

      logger.info(`Product created: ${product.title} (SKU: ${product.masterSku})`);

      return res.status(201).json({
        success: true,
        data: {
          ...product.toObject(),
          variants: createdVariants,
        },
      });
    } catch (error: any) {
      logger.error('Failed to create product:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to create product' },
      });
    }
  }

  // PUT /api/v1/products/:id - Update product details
  static async update(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const { title, description, brand, category, tags, images, status, defaultCostPrice, defaultRetailPrice, shippingCharge, defaultShippingPrice } = req.body;

      const updateData: any = {
        title,
        description,
        brand,
        category,
        tags,
        images,
        status,
        defaultCostPrice,
        defaultRetailPrice,
      };

      if (typeof shippingCharge === 'number' && !isNaN(shippingCharge)) {
        updateData.shippingCharge = Math.max(0, shippingCharge);
      } else if (typeof defaultShippingPrice === 'number' && !isNaN(defaultShippingPrice)) {
        updateData.shippingCharge = Math.max(0, defaultShippingPrice);
      }

      const product = await CanonicalProduct.findOneAndUpdate(
        { _id: id, organizationId: req.tenantId },
        {
          $set: updateData,
        },
        { new: true }
      );

      if (!product) {
        return res.status(404).json({
          success: false,
          error: { message: 'Product not found', code: 'NOT_FOUND' },
        });
      }

      await NotificationService.notifyProductModified({
        organizationId: req.tenantId,
        productTitle: product.title,
        source: 'Platform Catalog Editor',
        changesSummary: `Updated status: ${product.status}, default retail price: ${product.defaultRetailPrice}.`,
        link: '/products',
      });

      // Automatically propagate updates to mapped channels (eBay, Shopify) for real-time consistency
      try {
        const mappings = await ProductMapping.find({
          organizationId: req.tenantId,
          canonicalProductId: product._id,
          status: MappingStatus.MAPPED,
        })
          .populate('channelConnectionId')
          .populate('channelProductId')
          .lean();

        for (const m of mappings) {
          const conn: any = m.channelConnectionId;
          const chProd: any = m.channelProductId;
          if (!conn || conn.status !== ChannelStatus.ACTIVE) continue;

          if (conn.channelType === ChannelType.EBAY && chProd?.sku) {
            try {
              const { host, token } = await EbayService.getValidCredentials(conn);
              const invItem = await InventoryItem.findOne({
                organizationId: req.tenantId,
                canonicalVariantId: m.canonicalVariantId,
              });
              const rawListing = chProd.externalListingId || chProd.externalProductId || chProd.rawPayload?.listingId || chProd.sku;
              const existingListingId = chProd.externalListingId || String(rawListing || '').match(/\d{9,14}/)?.[0];
              await EbayService.setInventoryItem(host, token, chProd.sku, {
                title: product.title,
                description: product.description || product.title,
                quantity: invItem?.availableToAllocate ?? chProd.inventoryQuantity ?? 0,
                price: product.defaultRetailPrice || chProd.price,
                images: (product.images || []).map((img: any) => typeof img === 'string' ? img : img.url).filter(Boolean),
                brand: product.brand,
                category: product.category,
                marketplaceId: conn.config?.marketplaceId || (conn.name.toLowerCase().includes('uk') || conn.name.toLowerCase().includes('gem') ? 'EBAY_GB' : undefined),
                listingId: existingListingId,
              });
              await ChannelProduct.findByIdAndUpdate(chProd._id, {
                $set: {
                  title: product.title,
                  price: product.defaultRetailPrice || chProd.price,
                  lastSyncedAt: new Date(),
                },
              });
              logger.info(`Auto-propagated product update to eBay for SKU ${chProd.sku}`);
            } catch (ebayErr: any) {
              logger.warn(`Failed to auto-propagate product update to eBay for SKU ${chProd.sku}: ${ebayErr.message}`);
            }
          } else if (conn.channelType === ChannelType.SHOPIFY && chProd?.externalProductId) {
            try {
              const { domain, token } = ShopifyService.getCredentials(conn);
              await ShopifyService.updateProduct(domain, token, chProd.externalProductId, {
                title: product.title,
                description: product.description,
                brand: product.brand,
                category: product.category,
                tags: product.tags,
                images: (product.images || []).map((img: any) => typeof img === 'string' ? img : img.url),
              });
              await ChannelProduct.findByIdAndUpdate(chProd._id, {
                $set: {
                  title: product.title,
                  lastSyncedAt: new Date(),
                },
              });
              logger.info(`Auto-propagated product update to Shopify for product ${chProd.externalProductId}`);
            } catch (shErr: any) {
              logger.warn(`Failed to auto-propagate product update to Shopify: ${shErr.message}`);
            }
          }
        }
      } catch (propErr: any) {
        logger.error(`Error auto-propagating product update to channels: ${propErr.message}`);
      }

      return res.json({
        success: true,
        data: product,
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to update product' },
      });
    }
  }

  // DELETE /api/v1/products/:id - Unmap from all channels & permanently delete from platform
  static async delete(req: Request, res: Response) {
    return ProductsController.unmapAndDelete(req, res);
  }

  /**
   * Helper to execute deletion of a single product from connected external stores and platform database.
   */
  static async executeProductDeletion(
    productId: string,
    tenantId: string,
    deleteFromStores: boolean
  ): Promise<{
    success: boolean;
    productId: string;
    title: string;
    masterSku: string;
    unmappedCount: number;
    unmappedStores: string[];
    error?: string;
  }> {
    const product = await CanonicalProduct.findOne({
      _id: productId,
      organizationId: tenantId,
    });

    if (!product) {
      return {
        success: false,
        productId,
        title: '',
        masterSku: '',
        unmappedCount: 0,
        unmappedStores: [],
        error: 'Product not found',
      };
    }

    // 1. Find all variants of this canonical product
    const variants = await ProductVariant.find({
      organizationId: tenantId,
      canonicalProductId: product._id,
    });
    const variantIds = variants.map((v) => v._id);

    // 2. Find all mappings for this product or any of its variants
    const mappings = await ProductMapping.find({
      organizationId: tenantId,
      $or: [
        { canonicalProductId: product._id },
        { canonicalVariantId: { $in: variantIds } },
      ],
    })
      .populate('channelConnectionId')
      .populate('channelProductId');

    let unmappedCount = 0;
    const unmappedStores: string[] = [];

    // 3. For each mapping: un-map, and optionally delete on external channels if deleteFromStores is true
    for (const m of mappings) {
      const conn: any = m.channelConnectionId;
      const chProd: any = m.channelProductId;
      if (!conn) continue;

      if (deleteFromStores) {
        if (conn.channelType === ChannelType.SHOPIFY && chProd?.externalProductId) {
          try {
            const { domain, token } = ShopifyService.getCredentials(conn);
            const ok = await ShopifyService.deleteProduct(domain, token, chProd.externalProductId);
            if (ok) {
              unmappedStores.push(`Shopify (${conn.name})`);
              unmappedCount++;
            }
          } catch (shErr: any) {
            logger.warn(`Could not delete product ${chProd.externalProductId} from Shopify: ${shErr.message}`);
          }
        } else if (conn.channelType === ChannelType.EBAY) {
          try {
            const rawListing =
              chProd?.externalListingId ||
              chProd?.externalProductId ||
              chProd?.rawPayload?.listingId ||
              chProd?.rawPayload?.itemId ||
              chProd?.rawPayload?.ebayItem?.listingId ||
              chProd?.rawPayload?.ebayItem?.itemId ||
              chProd?.sku;
            const listingId = String(rawListing || '').match(/\d{9,14}/)?.[0];
            const sku =
              chProd?.sku ||
              variants.find((v) => v._id.toString() === m.canonicalVariantId?.toString())?.sku ||
              product.masterSku;
            const { host, token } = await EbayService.getValidCredentials(conn);
            const { siteId } = EbayService.resolveMarketplace(conn);
            const ok = await EbayService.deleteInventoryItem(host, token, sku, listingId, siteId);
            if (ok) {
              unmappedStores.push(`eBay (${conn.name})`);
              unmappedCount++;
            }
          } catch (ebErr: any) {
            logger.warn(`Could not delete eBay item for product ${product.masterSku}: ${ebErr.message}`);
          }
        } else if (conn.channelType === ChannelType.CUSTOM_STORE) {
          unmappedStores.push(`Custom Store (${conn.name})`);
          unmappedCount++;
        }

        if (chProd?._id) {
          if (conn.channelType === ChannelType.EBAY) {
            // Keep tombstone record marked ENDED so background sync scheduler never resurrects it
            await ChannelProduct.findByIdAndUpdate(chProd._id, {
              $set: {
                status: ChannelProductStatus.ENDED,
                syncStatus: SyncStatus.OUT_OF_SYNC,
              },
            });
          } else {
            await ChannelProduct.deleteOne({ _id: chProd._id });
          }
        }
      } else {
        // Unmap only: keep store listing alive on eBay / Shopify, only detach mapping
        if (conn.channelType === ChannelType.SHOPIFY) {
          unmappedStores.push(`Shopify (${conn.name})`);
        } else if (conn.channelType === ChannelType.EBAY) {
          unmappedStores.push(`eBay (${conn.name})`);
        } else {
          unmappedStores.push(`${conn.name}`);
        }
        unmappedCount++;

        if (chProd?._id) {
          await ChannelProduct.findByIdAndUpdate(chProd._id, {
            $set: {
              syncStatus: SyncStatus.OUT_OF_SYNC,
            },
          });
        }
      }
    }

    // 4. Cascade delete database entities in a transaction
    await runInTransaction(async (session) => {
      const opts = session ? { session } : {};

      await ProductMapping.deleteMany(
        {
          organizationId: tenantId,
          $or: [
            { canonicalProductId: product._id },
            { canonicalVariantId: { $in: variantIds } },
          ],
        },
        opts
      );

      await InventoryMovement.deleteMany(
        {
          organizationId: tenantId,
          canonicalVariantId: { $in: variantIds },
        },
        opts
      );

      await InventoryItem.deleteMany(
        {
          organizationId: tenantId,
          canonicalVariantId: { $in: variantIds },
        },
        opts
      );

      await ProductCostHistory.deleteMany(
        {
          organizationId: tenantId,
          canonicalProductId: product._id,
        },
        opts
      );

      await ProductVariant.deleteMany(
        {
          organizationId: tenantId,
          canonicalProductId: product._id,
        },
        opts
      );

      await CanonicalProduct.deleteOne(
        {
          _id: product._id,
          organizationId: tenantId,
        },
        opts
      );
    });

    return {
      success: true,
      productId,
      title: product.title,
      masterSku: product.masterSku,
      unmappedCount,
      unmappedStores,
    };
  }

  // POST /api/v1/products/:id/unmap-channel
  // Unmaps a product from a single specific channel, strictly preserving canonical product & variants
  static async unmapChannel(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const { channelConnectionId, deleteFromStore = true } = req.body;

      if (!channelConnectionId) {
        return res.status(400).json({
          success: false,
          error: { message: 'Must provide channelConnectionId to unmap', code: 'INVALID_INPUT' },
        });
      }

      const product = await CanonicalProduct.findOne({
        _id: id,
        organizationId: req.tenantId,
      });

      if (!product) {
        return res.status(404).json({
          success: false,
          error: { message: 'Product not found', code: 'NOT_FOUND' },
        });
      }

      const variants = await ProductVariant.find({
        organizationId: req.tenantId,
        canonicalProductId: product._id,
      });
      const variantIds = variants.map((v) => v._id);

      const mappings = await ProductMapping.find({
        organizationId: req.tenantId,
        channelConnectionId,
        $or: [
          { canonicalProductId: product._id },
          { canonicalVariantId: { $in: variantIds } },
        ],
      })
        .populate('channelConnectionId')
        .populate('channelProductId');

      if (mappings.length === 0) {
        return res.status(400).json({
          success: false,
          error: { message: 'Product is not mapped to this channel', code: 'NOT_MAPPED' },
        });
      }

      let storeName = 'Sales Channel';
      const doDeleteStoreListing =
        deleteFromStore === true ||
        deleteFromStore === 'true' ||
        req.query?.deleteFromStore === 'true';

      for (const m of mappings) {
        const conn: any = m.channelConnectionId;
        const chProd: any = m.channelProductId;
        if (!conn) continue;
        storeName = conn.name || storeName;

        if (doDeleteStoreListing) {
          if (conn.channelType === ChannelType.SHOPIFY && chProd?.externalProductId) {
            try {
              const { domain, token } = ShopifyService.getCredentials(conn);
              await ShopifyService.deleteProduct(domain, token, chProd.externalProductId);
            } catch (shErr: any) {
              logger.warn(`Could not delete product ${chProd.externalProductId} from Shopify: ${shErr.message}`);
            }
          } else if (conn.channelType === ChannelType.EBAY) {
            try {
              const rawListing =
                chProd?.externalListingId ||
                chProd?.externalProductId ||
                chProd?.rawPayload?.listingId ||
                chProd?.rawPayload?.itemId ||
                chProd?.rawPayload?.ebayItem?.listingId ||
                chProd?.rawPayload?.ebayItem?.itemId ||
                chProd?.sku;
              const listingId = String(rawListing || '').match(/\d{9,14}/)?.[0];
              const sku =
                chProd?.sku ||
                variants.find((v) => v._id.toString() === m.canonicalVariantId?.toString())?.sku ||
                product.masterSku;
              const { host, token } = await EbayService.getValidCredentials(conn);
              const { siteId } = EbayService.resolveMarketplace(conn);
              await EbayService.deleteInventoryItem(host, token, sku, listingId, siteId);
            } catch (ebErr: any) {
              logger.warn(`Could not delete eBay item for product ${product.masterSku}: ${ebErr.message}`);
            }
          }

          if (chProd?._id) {
            if (conn.channelType === ChannelType.EBAY) {
              await ChannelProduct.findByIdAndUpdate(chProd._id, {
                $set: {
                  status: ChannelProductStatus.ENDED,
                  syncStatus: SyncStatus.OUT_OF_SYNC,
                },
              });
            } else {
              await ChannelProduct.deleteOne({ _id: chProd._id });
            }
          }
        } else {
          // Detach only: keep store listing active
          if (chProd?._id) {
            await ChannelProduct.findByIdAndUpdate(chProd._id, {
              $set: { syncStatus: SyncStatus.OUT_OF_SYNC },
            });
          }
        }
      }

      // Delete only the ProductMapping records for this specific channel
      await ProductMapping.deleteMany({
        organizationId: req.tenantId,
        channelConnectionId,
        $or: [
          { canonicalProductId: product._id },
          { canonicalVariantId: { $in: variantIds } },
        ],
      });

      // Count remaining active mappings for this product
      const remainingMappings = await ProductMapping.countDocuments({
        organizationId: req.tenantId,
        status: MappingStatus.MAPPED,
        $or: [
          { canonicalProductId: product._id },
          { canonicalVariantId: { $in: variantIds } },
        ],
      });

      await NotificationService.create({
        organizationId: req.tenantId!,
        title: `Product Unmapped from ${storeName}`,
        message: `Product "${product.title}" was successfully unmapped from ${storeName}${
          doDeleteStoreListing ? ' (store listing removed)' : ''
        }. Platform master product preserved.`,
        severity: NotificationSeverity.INFO,
        category: NotificationCategory.INTEGRATION,
        link: '/products',
      });

      return res.json({
        success: true,
        data: {
          message: `Product "${product.title}" successfully unmapped from ${storeName}. Master product preserved on platform.`,
          channelConnectionId,
          storeName,
          remainingMappedCount: remainingMappings,
        },
      });
    } catch (error: any) {
      logger.error('Failed to unmap product from channel:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to unmap product from channel' },
      });
    }
  }

  // POST /api/v1/products/:id/unmap-all-channels
  // Master unmap: detaches product from all connected channels, keeping master canonical product intact
  static async unmapAllChannels(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const deleteFromStores =
        req.body?.deleteFromStores === true ||
        req.query?.deleteFromStores === 'true' ||
        req.body?.deleteFromStores === 'true';

      const product = await CanonicalProduct.findOne({
        _id: id,
        organizationId: req.tenantId,
      });

      if (!product) {
        return res.status(404).json({
          success: false,
          error: { message: 'Product not found', code: 'NOT_FOUND' },
        });
      }

      const variants = await ProductVariant.find({
        organizationId: req.tenantId,
        canonicalProductId: product._id,
      });
      const variantIds = variants.map((v) => v._id);

      const mappings = await ProductMapping.find({
        organizationId: req.tenantId,
        $or: [
          { canonicalProductId: product._id },
          { canonicalVariantId: { $in: variantIds } },
        ],
      })
        .populate('channelConnectionId')
        .populate('channelProductId');

      const unmappedStores: string[] = [];

      for (const m of mappings) {
        const conn: any = m.channelConnectionId;
        const chProd: any = m.channelProductId;
        if (!conn) continue;

        if (deleteFromStores) {
          if (conn.channelType === ChannelType.SHOPIFY && chProd?.externalProductId) {
            try {
              const { domain, token } = ShopifyService.getCredentials(conn);
              await ShopifyService.deleteProduct(domain, token, chProd.externalProductId);
              unmappedStores.push(`Shopify (${conn.name})`);
            } catch (shErr: any) {
              logger.warn(`Could not delete product ${chProd.externalProductId} from Shopify: ${shErr.message}`);
            }
          } else if (conn.channelType === ChannelType.EBAY) {
            try {
              const rawListing =
                chProd?.externalListingId ||
                chProd?.externalProductId ||
                chProd?.rawPayload?.listingId ||
                chProd?.rawPayload?.itemId ||
                chProd?.rawPayload?.ebayItem?.listingId ||
                chProd?.rawPayload?.ebayItem?.itemId ||
                chProd?.sku;
              const listingId = String(rawListing || '').match(/\d{9,14}/)?.[0];
              const sku =
                chProd?.sku ||
                variants.find((v) => v._id.toString() === m.canonicalVariantId?.toString())?.sku ||
                product.masterSku;
              const { host, token } = await EbayService.getValidCredentials(conn);
              const { siteId } = EbayService.resolveMarketplace(conn);
              await EbayService.deleteInventoryItem(host, token, sku, listingId, siteId);
              unmappedStores.push(`eBay (${conn.name})`);
            } catch (ebErr: any) {
              logger.warn(`Could not delete eBay item for product ${product.masterSku}: ${ebErr.message}`);
            }
          } else if (conn.channelType === ChannelType.CUSTOM_STORE) {
            unmappedStores.push(`Custom Store (${conn.name})`);
          }

          if (chProd?._id) {
            if (conn.channelType === ChannelType.EBAY) {
              await ChannelProduct.findByIdAndUpdate(chProd._id, {
                $set: {
                  status: ChannelProductStatus.ENDED,
                  syncStatus: SyncStatus.OUT_OF_SYNC,
                },
              });
            } else {
              await ChannelProduct.deleteOne({ _id: chProd._id });
            }
          }
        } else {
          unmappedStores.push(conn.name);
          if (chProd?._id) {
            await ChannelProduct.findByIdAndUpdate(chProd._id, {
              $set: { syncStatus: SyncStatus.OUT_OF_SYNC },
            });
          }
        }
      }

      // Delete all ProductMapping records for this product
      await ProductMapping.deleteMany({
        organizationId: req.tenantId,
        $or: [
          { canonicalProductId: product._id },
          { canonicalVariantId: { $in: variantIds } },
        ],
      });

      // DO NOT delete CanonicalProduct, ProductVariant, InventoryItem!
      const storeDetails =
        unmappedStores.length > 0
          ? `unmapped from ${Array.from(new Set(unmappedStores)).join(', ')}`
          : 'unmapped from all channels';

      await NotificationService.create({
        organizationId: req.tenantId!,
        title: `Product Unmapped from All Stores: ${product.title}`,
        message: `Product "${product.title}" (${product.masterSku}) was successfully ${storeDetails}. Canonical master product is preserved.`,
        severity: NotificationSeverity.INFO,
        category: NotificationCategory.INTEGRATION,
        link: '/products',
      });

      return res.json({
        success: true,
        data: {
          message: `Product "${product.title}" was ${storeDetails}. It remains active in your platform catalog as 0 Mapped.`,
          unmappedCount: mappings.length,
          remainingMappedCount: 0,
        },
      });
    } catch (error: any) {
      logger.error('Failed to unmap product from all channels:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to unmap product from all channels' },
      });
    }
  }

  // POST /api/v1/products/:id/unmap-and-delete
  static async unmapAndDelete(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const deleteFromStores =
        req.body?.deleteFromStores === true ||
        req.query?.deleteFromStores === 'true' ||
        req.body?.deleteFromStores === 'true';

      const result = await ProductsController.executeProductDeletion(
        id,
        req.tenantId!,
        deleteFromStores
      );

      if (!result.success) {
        return res.status(404).json({
          success: false,
          error: { message: result.error || 'Product not found', code: 'NOT_FOUND' },
        });
      }

      const storeDetails =
        result.unmappedStores.length > 0
          ? deleteFromStores
            ? `unmapped & removed from ${Array.from(new Set(result.unmappedStores)).join(', ')}`
            : `unmapped from ${Array.from(new Set(result.unmappedStores)).join(', ')} (store listings kept active)`
          : 'unmapped from all channels';

      await NotificationService.create({
        organizationId: req.tenantId!,
        title: `Product Deleted and Unmapped: ${result.title}`,
        message: `Product "${result.title}" (${result.masterSku}) was successfully ${storeDetails} and deleted from the platform.`,
        severity: NotificationSeverity.WARNING,
        category: NotificationCategory.INTEGRATION,
        link: '/products',
      });

      logger.info(
        `[Product Unmap & Delete] Product "${result.title}" (${id}) unmapped from ${result.unmappedCount} channel listings and deleted from platform`
      );

      return res.json({
        success: true,
        data: {
          message: `Product "${result.title}" successfully ${storeDetails} and deleted from platform catalog.`,
          unmappedCount: result.unmappedCount,
        },
      });
    } catch (error: any) {
      logger.error('Failed to unmap and delete product:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to unmap and delete product' },
      });
    }
  }

  // POST /api/v1/products/bulk-delete
  static async bulkDelete(req: Request, res: Response) {
    try {
      const { productIds, deleteFromStores = true } = req.body;

      if (!Array.isArray(productIds) || productIds.length === 0) {
        return res.status(400).json({
          success: false,
          error: { message: 'Must provide an array of productIds to delete' },
        });
      }

      const uniqueIds = Array.from(new Set(productIds.map((id: any) => String(id)).filter(Boolean)));
      if (uniqueIds.length === 0) {
        return res.status(400).json({
          success: false,
          error: { message: 'No valid productIds provided' },
        });
      }

      const succeeded: any[] = [];
      const failed: any[] = [];
      let totalUnmapped = 0;
      const allStores: string[] = [];

      for (const pId of uniqueIds) {
        try {
          const resDel = await ProductsController.executeProductDeletion(
            pId,
            req.tenantId!,
            deleteFromStores
          );
          if (resDel.success) {
            succeeded.push({
              id: resDel.productId,
              title: resDel.title,
              masterSku: resDel.masterSku,
            });
            totalUnmapped += resDel.unmappedCount;
            allStores.push(...resDel.unmappedStores);
          } else {
            failed.push({ id: pId, error: resDel.error || 'Failed to delete' });
          }
        } catch (err: any) {
          logger.error(`Error deleting product ${pId} in bulkDelete:`, err);
          failed.push({ id: pId, error: err.message || 'Unexpected deletion error' });
        }
      }

      const uniqueStores = Array.from(new Set(allStores));
      const storeDetails =
        uniqueStores.length > 0
          ? deleteFromStores
            ? `removed from ${uniqueStores.join(', ')}`
            : `unmapped from ${uniqueStores.join(', ')} (store listings kept active)`
          : 'unmapped from all channels';

      if (succeeded.length > 0) {
        await NotificationService.create({
          organizationId: req.tenantId!,
          title: `Bulk Deletion: ${succeeded.length} Product(s) Deleted`,
          message: `${succeeded.length} product(s) were successfully ${storeDetails} and removed from the platform.`,
          severity: NotificationSeverity.WARNING,
          category: NotificationCategory.INTEGRATION,
          link: '/products',
        });
      }

      return res.json({
        success: true,
        data: {
          message: `Successfully deleted ${succeeded.length} of ${uniqueIds.length} product(s)${uniqueStores.length > 0 ? ` (${storeDetails})` : ''}.`,
          deletedCount: succeeded.length,
          failedCount: failed.length,
          totalRequested: uniqueIds.length,
          succeeded,
          failed,
          unmappedCount: totalUnmapped,
          affectedStores: uniqueStores,
        },
      });
    } catch (error: any) {
      logger.error('Failed to perform bulk product deletion:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to perform bulk product deletion' },
      });
    }
  }

  // GET /api/v1/products/summary-counts - Returns unified catalog and multi-store channel statistics
  static async getSummaryCounts(req: Request, res: Response) {
    try {
      const tenantId = req.tenantId;
      const tenantOrgId = tenantId && mongoose.Types.ObjectId.isValid(tenantId)
        ? new mongoose.Types.ObjectId(tenantId)
        : tenantId;

      // 1. Clean up any ended or unmapped channel products to ensure database consistency
      await ChannelProduct.deleteMany({
        organizationId: tenantId,
        status: { $in: [ChannelProductStatus.ENDED, ChannelProductStatus.UNPUBLISHED] },
      }).catch((err: any) =>
        logger.warn(`[getSummaryCounts] Stale ended products cleanup: ${err.message}`)
      );

      // 2. Fetch active channels first
      const activeChannels = await ChannelConnection.find({
        organizationId: tenantId,
        status: ChannelStatus.ACTIVE,
      }).lean();

      const activeChannelIds = activeChannels.map((c) => c._id);
      const activeChannelObjectIds = activeChannels
        .map((c) => (mongoose.Types.ObjectId.isValid(c._id) ? new mongoose.Types.ObjectId(c._id) : null))
        .filter(Boolean);

      const channelFilterList = Array.from(
        new Set([...activeChannelIds, ...activeChannelObjectIds])
      );
      const orgFilterList = [tenantId, tenantOrgId].filter(Boolean);

      const [
        totalMasterProducts,
        totalVariants,
        activeMappings,
        storeProductCountsAgg,
        listingCountsAgg,
        mappedCountsAgg,
      ] = await Promise.all([
        CanonicalProduct.countDocuments({ organizationId: tenantId }),
        ProductVariant.countDocuments({ organizationId: tenantId }),
        ProductMapping.find(
          {
            organizationId: tenantId,
            channelConnectionId: { $in: activeChannelIds },
            status: MappingStatus.MAPPED,
          },
          { canonicalProductId: 1, channelConnectionId: 1 }
        ).lean(),
        ChannelProduct.aggregate([
          {
            $match: {
              organizationId: { $in: orgFilterList },
              channelConnectionId: { $in: channelFilterList },
              status: ChannelProductStatus.ACTIVE,
            },
          },
          {
            $group: {
              _id: {
                channelConnectionId: '$channelConnectionId',
                externalProductId: '$externalProductId',
              },
            },
          },
          {
            $group: {
              _id: '$_id.channelConnectionId',
              totalStoreProducts: { $sum: 1 },
            },
          },
        ]),
        ChannelProduct.aggregate([
          {
            $match: {
              organizationId: { $in: orgFilterList },
              channelConnectionId: { $in: channelFilterList },
              status: ChannelProductStatus.ACTIVE,
            },
          },
          { $group: { _id: '$channelConnectionId', totalListings: { $sum: 1 } } },
        ]),
        ProductMapping.aggregate([
          {
            $match: {
              organizationId: { $in: orgFilterList },
              channelConnectionId: { $in: channelFilterList },
              status: MappingStatus.MAPPED,
            },
          },
          { $group: { _id: '$channelConnectionId', totalMapped: { $sum: 1 } } },
        ]),
      ]);

      const channelBreakdown: Record<
        string,
        {
          channelId: string;
          channelName: string;
          channelType: string;
          storeProductsCount: number;
          productsCount: number;
          listingsCount: number;
          mappedCount: number;
          mappedCanonicalCount: number;
          mappedPercentage: number;
        }
      > = {};

      const channelCanonicalProdsMap: Record<string, Set<string>> = {};

      for (const ch of activeChannels) {
        const chIdStr = ch._id.toString();
        const storeProds =
          storeProductCountsAgg.find((s) => s._id?.toString() === chIdStr)?.totalStoreProducts || 0;
        const listings =
          listingCountsAgg.find((l) => l._id?.toString() === chIdStr)?.totalListings || 0;
        const mapped =
          mappedCountsAgg.find((m) => m._id?.toString() === chIdStr)?.totalMapped || 0;

        channelBreakdown[chIdStr] = {
          channelId: chIdStr,
          channelName: ch.name,
          channelType: ch.channelType,
          storeProductsCount: storeProds,
          productsCount: storeProds || listings,
          listingsCount: listings,
          mappedCount: mapped,
          mappedCanonicalCount: 0,
          mappedPercentage: listings > 0 ? Math.round((mapped / listings) * 100) : 0,
        };
        channelCanonicalProdsMap[chIdStr] = new Set();
      }

      const mappedCanonicalIds = new Set<string>();
      const prodToChannelMap = new Map<string, Set<string>>();

      for (const m of activeMappings) {
        const prodId = m.canonicalProductId?.toString();
        const chId = m.channelConnectionId?.toString();
        if (prodId) {
          mappedCanonicalIds.add(prodId);
          if (chId && channelCanonicalProdsMap[chId]) {
            channelCanonicalProdsMap[chId].add(prodId);
          }
          if (chId) {
            if (!prodToChannelMap.has(prodId)) {
              prodToChannelMap.set(prodId, new Set<string>());
            }
            prodToChannelMap.get(prodId)!.add(chId);
          }
        }
      }

      for (const chId in channelCanonicalProdsMap) {
        if (channelBreakdown[chId]) {
          channelBreakdown[chId].mappedCanonicalCount = channelCanonicalProdsMap[chId].size;
        }
      }

      // Products with strictly 0 active mappings (added in platform, not on any channel)
      const zeroMappedProducts = Math.max(0, totalMasterProducts - mappedCanonicalIds.size);

      // Incomplete mapped products (mapped to at least 1 channel, but missing at least 1 active channel)
      let incompleteMappedProducts = 0;
      if (activeChannels.length > 1) {
        for (const chSet of prodToChannelMap.values()) {
          if (chSet.size > 0 && chSet.size < activeChannels.length) {
            incompleteMappedProducts++;
          }
        }
      }

      const shopifyChannels = activeChannels.filter((c) => c.channelType === ChannelType.SHOPIFY);
      const ebayChannels = activeChannels.filter((c) => c.channelType === ChannelType.EBAY);
      const customChannels = activeChannels.filter((c) => c.channelType === ChannelType.CUSTOM_STORE);

      const buildChannelStats = (channels: typeof activeChannels, defaultName: string, channelTypeStr: string) => {
        if (channels.length === 0) {
          return {
            channelId: '',
            channelName: defaultName,
            channelType: channelTypeStr,
            storeProductsCount: 0,
            productsCount: 0,
            listingsCount: 0,
            mappedCount: 0,
            mappedCanonicalCount: 0,
            mappedPercentage: 0,
          };
        }

        let storeProductsCount = 0;
        let listingsCount = 0;
        let mappedCount = 0;
        const unionCanonicalProdIds = new Set<string>();

        for (const ch of channels) {
          const b = channelBreakdown[ch._id.toString()];
          if (b) {
            storeProductsCount += b.storeProductsCount;
            listingsCount += b.listingsCount;
            mappedCount += b.mappedCount;
          }
          for (const pid of channelCanonicalProdsMap[ch._id.toString()] || []) {
            unionCanonicalProdIds.add(pid);
          }
        }

        const mappedPercentage = listingsCount > 0 ? Math.round((mappedCount / listingsCount) * 100) : 0;

        return {
          channelId: channels[0]._id.toString(),
          channelName: channels.length > 1 ? `${defaultName} (${channels.length} Stores)` : channels[0].name,
          channelType: channelTypeStr,
          storeProductsCount,
          productsCount: storeProductsCount || listingsCount,
          listingsCount,
          mappedCount,
          mappedCanonicalCount: unionCanonicalProdIds.size,
          mappedPercentage,
        };
      };

      const shopifyStats = buildChannelStats(shopifyChannels, 'Shopify', 'SHOPIFY');
      const ebayStats = buildChannelStats(ebayChannels, 'eBay', 'EBAY');
      const customStats = buildChannelStats(customChannels, 'Custom Store', 'CUSTOM_STORE');

      return res.json({
        success: true,
        data: {
          totalMasterProducts,
          totalVariants,
          totalTrackedSkus: totalVariants,
          totalMappings: activeMappings.length,
          zeroMappedProducts,
          incompleteMappedProducts,
          totalNeedsMapping: zeroMappedProducts + incompleteMappedProducts,
          channelBreakdown,
          shopify: shopifyStats,
          ebay: ebayStats,
          custom: customStats,
          activeChannelsCount: activeChannels.length,
        },
      });
    } catch (error: any) {
      logger.error('Failed to get summary counts:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to fetch catalog summary counts' },
      });
    }
  }

  // GET /api/v1/products/zero-mapped - List all canonical products with 0 active mappings or unmapped from channels
  static async listZeroMapped(req: Request, res: Response) {
    try {
      const search = (req.query.search as string) || '';
      const filter = (req.query.filter as string) || 'all';

      const activeChannels = await ChannelConnection.find({
        organizationId: req.tenantId,
        status: ChannelStatus.ACTIVE,
      }).lean();

      const prodQuery: any = { organizationId: req.tenantId };
      if (search) {
        prodQuery.$or = [
          { title: { $regex: search, $options: 'i' } },
          { masterSku: { $regex: search, $options: 'i' } },
          { brand: { $regex: search, $options: 'i' } },
        ];
      }

      const products = await CanonicalProduct.find(prodQuery)
        .sort({ createdAt: -1 })
        .lean();

      const productIds = products.map((p) => p._id);

      const variants = await ProductVariant.find({
        canonicalProductId: { $in: productIds },
        organizationId: req.tenantId,
      }).lean();

      const variantIds = variants.map((v) => v._id);
      const inventoryItems = await InventoryItem.find({
        canonicalVariantId: { $in: variantIds },
        organizationId: req.tenantId,
      }).lean();

      const mappings = await ProductMapping.find({
        canonicalProductId: { $in: productIds },
        organizationId: req.tenantId,
      })
        .populate('channelConnectionId', 'name channelType status')
        .lean();

      const enrichedList: any[] = [];

      for (const prod of products) {
        const prodVariants = variants.filter(
          (v) => v.canonicalProductId.toString() === prod._id.toString()
        );
        const prodMappings = mappings.filter(
          (m) => m.canonicalProductId.toString() === prod._id.toString()
        );

        const activeMapped = prodMappings.filter((m) => m.status === MappingStatus.MAPPED);
        const unmapped = prodMappings.filter((m) => m.status === MappingStatus.UNMAPPED);

        const totalStock = prodVariants.reduce((sum, v) => {
          const inv = inventoryItems.find(
            (i) => i.canonicalVariantId.toString() === v._id.toString()
          );
          return sum + (inv?.trackedStock || 0);
        }, 0);

        const unmappedFrom = unmapped.map((m: any) => ({
          channelConnectionId: m.channelConnectionId?._id || m.channelConnectionId,
          channelName: m.channelConnectionId?.name || 'Store',
          channelType: m.channelConnectionId?.channelType || m.channelType,
          unmappedAt: m.unmappedAt || m.updatedAt,
          unmappedReason: m.unmappedReason || 'Unmapped from product mapping page',
        }));

        const activeChannelsList = activeMapped.map((m: any) => ({
          channelConnectionId: m.channelConnectionId?._id || m.channelConnectionId,
          channelName: m.channelConnectionId?.name || 'Store',
          channelType: m.channelConnectionId?.channelType || m.channelType,
        }));

        const activeChannelIdSet = new Set(
          activeChannelsList.map((c) => String(c.channelConnectionId))
        );

        const availableChannels = activeChannels.map((c: any) => {
          const isMapped = activeChannelIdSet.has(String(c._id));
          const wasUnmapped = unmapped.some(
            (u: any) => String(u.channelConnectionId?._id || u.channelConnectionId) === String(c._id)
          );
          return {
            channelConnectionId: c._id,
            channelName: c.name,
            channelType: c.channelType,
            isMapped,
            isPreviouslyUnmapped: wasUnmapped,
          };
        });

        const isZeroMapped = activeMapped.length === 0;
        const missingChannels = availableChannels.filter((c) => !c.isMapped);
        const isPartiallyMapped = activeMapped.length > 0 && missingChannels.length > 0;

        // Include all products that have 0 active mappings OR have unmapped channel records OR missing channels
        if (isZeroMapped || isPartiallyMapped || unmapped.length > 0) {
          enrichedList.push({
            ...prod,
            variants: prodVariants,
            totalStock,
            activeMappedCount: activeMapped.length,
            isZeroMapped,
            isPartiallyMapped,
            missingChannels,
            unmappedFrom,
            activeChannels: activeChannelsList,
            availableChannels,
          });
        }
      }

      let finalList = enrichedList;
      if (filter === 'zero_only') {
        finalList = enrichedList.filter((p) => p.isZeroMapped);
      } else if (filter === 'missing_ebay') {
        finalList = enrichedList.filter((p) =>
          p.missingChannels?.some((c: any) => c.channelType === ChannelType.EBAY)
        );
      } else if (filter === 'missing_shopify') {
        finalList = enrichedList.filter((p) =>
          p.missingChannels?.some((c: any) => c.channelType === ChannelType.SHOPIFY)
        );
      } else if (filter === 'unmapped_only') {
        finalList = enrichedList.filter((p) => (p.unmappedFrom || []).length > 0);
      }

      return res.json({
        success: true,
        data: finalList,
        totalZeroMapped: enrichedList.filter((p) => p.isZeroMapped).length,
        totalPartiallyMapped: enrichedList.filter((p) => p.isPartiallyMapped).length,
        totalWithUnmappedChannels: enrichedList.length,
        activeChannels: activeChannels.map((c: any) => ({
          id: c._id,
          name: c.name,
          channelType: c.channelType,
        })),
      });
    } catch (error: any) {
      logger.error('Failed to list 0-mapped products:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to list 0-mapped products' },
      });
    }
  }

  // POST /api/v1/products/:id/publish - Push/publish a canonical product to connected channels (Shopify, etc.)
  static async publish(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const {
        channelConnectionId,
        channelConnectionIds,
        forceRepublish,
        markupPercent,
        channelMarkups,
      } = req.body;

      const product = await CanonicalProduct.findOne({
        _id: id,
        organizationId: req.tenantId,
      });

      if (!product) {
        return res.status(404).json({
          success: false,
          error: { message: 'Product not found', code: 'NOT_FOUND' },
        });
      }

      const variants = await ProductVariant.find({
        canonicalProductId: product._id,
        organizationId: req.tenantId,
      });

      if (variants.length === 0) {
        return res.status(400).json({
          success: false,
          error: { message: 'Product has no variants to publish' },
        });
      }

      const variantIds = variants.map((v) => v._id);
      const inventoryItems = await InventoryItem.find({
        canonicalVariantId: { $in: variantIds },
        organizationId: req.tenantId,
      });

      // Find channel connections
      const connQuery: any = {
        organizationId: req.tenantId,
        status: ChannelStatus.ACTIVE,
      };

      const targetIds = Array.isArray(channelConnectionIds) && channelConnectionIds.length > 0
        ? channelConnectionIds
        : (channelConnectionId ? (Array.isArray(channelConnectionId) ? channelConnectionId : [channelConnectionId]) : null);

      if (targetIds && targetIds.length > 0) {
        connQuery._id = { $in: targetIds };
      }
      const connections = await ChannelConnection.find(connQuery);

      if (connections.length === 0) {
        return res.status(400).json({
          success: false,
          error: { message: 'No active sales channels found to publish to' },
        });
      }

      // Check if product is already mapped to the target channel (avoid duplicate pushing/mapping)
      if (connections.length === 1 && !forceRepublish) {
        const existingMappings = await ProductMapping.find({
          organizationId: req.tenantId,
          canonicalProductId: product._id,
          channelConnectionId: connections[0]._id,
          status: MappingStatus.MAPPED,
        });

        if (existingMappings.length > 0) {
          return res.json({
            success: true,
            data: {
              alreadyMapped: true,
              channelId: connections[0]._id,
              channelName: connections[0].name,
              channelType: connections[0].channelType,
              existingMappingsCount: existingMappings.length,
              message: `Product "${product.title}" is already mapped to ${connections[0].name} (${connections[0].channelType}). Do you want to push again?`,
            },
          });
        }
      }

      const results: any[] = [];

      // Determine effective shipping charge from request body, product variants, or canonical product
      const requestShipping = typeof req.body.shippingCharge === 'number' && !isNaN(req.body.shippingCharge) && req.body.shippingCharge > 0
        ? req.body.shippingCharge
        : (typeof req.body.shippingPrice === 'number' && !isNaN(req.body.shippingPrice) && req.body.shippingPrice > 0
            ? req.body.shippingPrice
            : 0);

      const maxVariantShipping = variants.reduce((max, v) => {
        const sc = typeof v.shippingCharge === 'number' && !isNaN(v.shippingCharge) ? v.shippingCharge : 0;
        return Math.max(max, sc);
      }, 0);

      const effectiveProductShipping = requestShipping > 0
        ? requestShipping
        : (typeof product.shippingCharge === 'number' && !isNaN(product.shippingCharge) && product.shippingCharge > 0
            ? product.shippingCharge
            : (maxVariantShipping > 0 ? maxVariantShipping : 0));

      if (effectiveProductShipping > 0 && (!product.shippingCharge || product.shippingCharge === 0)) {
        await CanonicalProduct.findByIdAndUpdate(product._id, { $set: { shippingCharge: effectiveProductShipping } }).catch(() => {});
      }

      for (const conn of connections) {
        const chIdStr = conn._id.toString();
        const defaultFee = conn.channelType === ChannelType.EBAY
          ? 15
          : (conn.channelType === ChannelType.SHOPIFY ? 5 : 10);
        const feePercent = typeof channelMarkups?.[chIdStr] === 'number'
          ? channelMarkups[chIdStr]
          : (typeof markupPercent === 'number' ? markupPercent : defaultFee);

        if (conn.channelType === ChannelType.SHOPIFY) {
          try {
            const { domain, token } = ShopifyService.getCredentials(conn);

            // Format variants with current stock and adjusted retail price ((platform price + shipping charge) + channel platform charge)
            const variantPayload = variants.map((v) => {
              const inv = inventoryItems.find(
                (i) => i.canonicalVariantId.toString() === v._id.toString()
              );
              const basePrice = typeof v.retailPrice === 'number' && !isNaN(v.retailPrice) && v.retailPrice > 0
                ? v.retailPrice
                : (typeof product.defaultRetailPrice === 'number' && product.defaultRetailPrice > 0 ? product.defaultRetailPrice : 0);
              const variantShipping = (typeof v.shippingCharge === 'number' && !isNaN(v.shippingCharge) && v.shippingCharge > 0)
                ? v.shippingCharge
                : effectiveProductShipping;
              const combinedPrice = basePrice + variantShipping;
              const finalPrice = feePercent > 0
                ? Math.round(combinedPrice * (1 + feePercent / 100) * 100) / 100
                : combinedPrice;

              return {
                title: v.title,
                sku: v.sku,
                barcode: v.barcode,
                retailPrice: finalPrice,
                compareAtPrice: v.compareAtPrice,
                weight: v.weight,
                stockQuantity: inv?.trackedStock || 0,
              };
            });

            // Check if existing mapping with Shopify product exists to update rather than create duplicate
            const existingMapping = await ProductMapping.findOne({
              organizationId: req.tenantId,
              canonicalProductId: product._id,
              channelConnectionId: conn._id,
            }).populate('channelProductId');

            const existingChProd: any = existingMapping?.channelProductId;
            let shopifyProduct: any = null;

            if (existingChProd?.externalProductId) {
              try {
                shopifyProduct = await ShopifyService.updateProduct(
                  domain,
                  token,
                  existingChProd.externalProductId,
                  {
                    title: product.title,
                    description: product.description,
                    brand: product.brand,
                    category: product.category,
                    tags: product.tags,
                    images: (product.images || []).map((img: any) =>
                      typeof img === 'string' ? img : img.url
                    ),
                  }
                );
              } catch (updErr: any) {
                logger.warn(
                  `Could not update existing Shopify product ${existingChProd.externalProductId}, falling back to publish: ${updErr.message}`
                );
              }
            }

            if (!shopifyProduct) {
              shopifyProduct = await ShopifyService.publishProduct(domain, token, {
                title: product.title,
                description: product.description,
                brand: product.brand,
                category: product.category,
                tags: product.tags,
                images: (product.images || []).map((img: any) =>
                  typeof img === 'string' ? img : img.url
                ),
                variants: variantPayload,
              });
            } else {
              // Also update variant price & inventory for existing Shopify product
              for (let i = 0; i < variants.length; i++) {
                const srcVariant = variants[i];
                const shVariant = shopifyProduct.variants?.[i] || shopifyProduct.variants?.[0];
                if (shVariant) {
                  const basePrice = typeof srcVariant.retailPrice === 'number' && srcVariant.retailPrice > 0 ? srcVariant.retailPrice : (product.defaultRetailPrice || 0);
                  const variantShipping = (typeof srcVariant.shippingCharge === 'number' && !isNaN(srcVariant.shippingCharge) && srcVariant.shippingCharge > 0)
                    ? srcVariant.shippingCharge
                    : effectiveProductShipping;
                  const combinedPrice = basePrice + variantShipping;
                  const finalPrice = feePercent > 0
                    ? Math.round(combinedPrice * (1 + feePercent / 100) * 100) / 100
                    : combinedPrice;

                  await ShopifyService.updateVariantPrice(
                    domain,
                    token,
                    String(shVariant.id),
                    finalPrice
                  );
                  const inv = inventoryItems.find(
                    (invItem) =>
                      invItem.canonicalVariantId.toString() === srcVariant._id.toString()
                  );
                  if (shVariant.inventory_item_id && inv) {
                    await ShopifyService.setInventoryLevel(
                      domain,
                      token,
                      String(shVariant.inventory_item_id),
                      inv.trackedStock || 0
                    );
                  }
                }
              }
            }

            // For each created/updated variant on Shopify, create/update ChannelProduct and ProductMapping
            const createdMappings: any[] = [];
            for (let i = 0; i < variants.length; i++) {
              const platformVariant = variants[i];
              const shVariant = shopifyProduct.variants?.[i] || shopifyProduct.variants?.[0];

              if (shVariant) {
                const channelProd = await ChannelProduct.findOneAndUpdate(
                  {
                    organizationId: req.tenantId,
                    channelConnectionId: conn._id,
                    externalProductId: String(shopifyProduct.id),
                    externalVariantId: String(shVariant.id),
                  },
                  {
                    channelType: ChannelType.SHOPIFY,
                    title: `${shopifyProduct.title} - ${shVariant.title}`,
                    sku: shVariant.sku || platformVariant.sku,
                    barcode: shVariant.barcode || platformVariant.barcode || '',
                    price: parseFloat(shVariant.price) || platformVariant.retailPrice,
                    inventoryQuantity: shVariant.inventory_quantity || 0,
                    status: ChannelProductStatus.ACTIVE,
                    syncStatus: SyncStatus.SYNCED,
                    lastSyncedAt: new Date(),
                    rawPayload: { product: shopifyProduct, variant: shVariant },
                  },
                  { upsert: true, new: true }
                );

                const mapping = await ProductMapping.findOneAndUpdate(
                  {
                    organizationId: req.tenantId,
                    canonicalVariantId: platformVariant._id,
                    channelConnectionId: conn._id,
                  },
                  {
                    $set: {
                      canonicalProductId: product._id,
                      canonicalVariantId: platformVariant._id,
                      channelConnectionId: conn._id,
                      channelProductId: channelProd._id,
                      channelType: ChannelType.SHOPIFY,
                      mappingConfidence: MappingConfidence.EXACT_SKU,
                      syncPrice: true,
                      syncInventory: true,
                      priceModifier: {
                        type: 'PERCENTAGE',
                        value: feePercent,
                      },
                      status: MappingStatus.MAPPED,
                    },
                    $unset: {
                      unmappedAt: 1,
                      unmappedReason: 1,
                    },
                  },
                  { upsert: true, new: true }
                );

                createdMappings.push(mapping);
              }
            }

            await ChannelConnection.findByIdAndUpdate(conn._id, {
              $set: { lastSyncAt: new Date() },
            }).catch(() => {});

            results.push({
              channelId: conn._id,
              channelName: conn.name,
              channelType: conn.channelType,
              status: 'SUCCESS',
              externalProductId: shopifyProduct.id,
              mappingsCount: createdMappings.length,
            });
          } catch (pubErr: any) {
            const rawErrors = pubErr.response?.data?.errors;
            let errorMsg = pubErr.message || 'Publishing failed';
            if (rawErrors) {
              if (typeof rawErrors === 'string') {
                errorMsg = rawErrors;
              } else if (typeof rawErrors === 'object') {
                errorMsg = JSON.stringify(rawErrors);
              }
            } else if (pubErr.response?.data?.message) {
              errorMsg = pubErr.response.data.message;
            }

            logger.error(`Failed to publish product ${product.masterSku} to ${conn.name}: ${errorMsg}`);
            results.push({
              channelId: conn._id,
              channelName: conn.name,
              channelType: conn.channelType,
              status: 'FAILED',
              error: errorMsg,
            });
          }
        } else if (conn.channelType === ChannelType.EBAY) {
          try {
            const { host, token } = await EbayService.getValidCredentials(conn);
            const createdMappings: any[] = [];

            for (let i = 0; i < variants.length; i++) {
              const platformVariant = variants[i];
              const inv = inventoryItems.find(
                (invItem) =>
                  invItem.canonicalVariantId.toString() === platformVariant._id.toString()
              );
              const variantTitle =
                variants.length === 1
                  ? product.title
                  : `${product.title} - ${platformVariant.title}`;
              const stock = inv?.trackedStock || 0;
              const images = (product.images || [])
                .map((img: any) => (typeof img === 'string' ? img : img.url))
                .filter(Boolean);

              const rawPrice = typeof platformVariant.retailPrice === 'number' && platformVariant.retailPrice > 0
                ? platformVariant.retailPrice
                : (typeof product.defaultRetailPrice === 'number' && product.defaultRetailPrice > 0 ? product.defaultRetailPrice : 0.99);
              const variantShipping = (typeof platformVariant.shippingCharge === 'number' && !isNaN(platformVariant.shippingCharge) && platformVariant.shippingCharge > 0)
                ? platformVariant.shippingCharge
                : effectiveProductShipping;
              const combinedPrice = rawPrice + variantShipping;
              const computedPrice = feePercent > 0
                ? Math.round(combinedPrice * (1 + feePercent / 100) * 100) / 100
                : combinedPrice;
              const finalPrice = Math.max(0.99, Number(computedPrice.toFixed(2)));

              const existingChProd = await ChannelProduct.findOne({
                organizationId: req.tenantId,
                channelConnectionId: conn._id,
                $or: [{ sku: platformVariant.sku }, { externalVariantId: platformVariant.sku }],
              });

              const existingListingId = existingChProd?.externalListingId || (existingChProd?.externalProductId && /^\d+$/.test(existingChProd.externalProductId) ? existingChProd.externalProductId : undefined);

              const setResult = await EbayService.setInventoryItem(host, token, platformVariant.sku, {
                title: variantTitle,
                description: product.description || product.title,
                quantity: stock,
                price: finalPrice,
                images,
                brand: product.brand || 'Generic',
                category: product.category,
                marketplaceId: conn.config?.marketplaceId || (conn.name.toLowerCase().includes('uk') || conn.name.toLowerCase().includes('gem') ? 'EBAY_GB' : undefined),
                listingId: existingListingId,
              });

              if (!setResult.success || (!setResult.listingId && !existingListingId)) {
                const failReason = setResult.error || `Publishing to eBay failed for SKU ${platformVariant.sku}: no confirmed ItemID returned from eBay`;
                logger.error(`[eBay Outbound Sync Failed] ${failReason}`);

                // Update ChannelProduct with failed status; DO NOT create or assume mapping
                await ChannelProduct.findOneAndUpdate(
                  {
                    organizationId: req.tenantId,
                    channelConnectionId: conn._id,
                    sku: platformVariant.sku,
                  },
                  {
                    channelType: ChannelType.EBAY,
                    externalProductId: setResult.offerId || platformVariant.sku,
                    externalVariantId: platformVariant.sku,
                    title: variantTitle,
                    sku: platformVariant.sku,
                    price: finalPrice,
                    inventoryQuantity: stock,
                    status: ChannelProductStatus.ERROR,
                    syncStatus: SyncStatus.FAILED,
                    lastSyncedAt: new Date(),
                    rawPayload: {
                      sku: platformVariant.sku,
                      error: failReason,
                      offerId: setResult.offerId,
                    },
                  },
                  { upsert: true, new: true }
                );

                throw new Error(failReason);
              }

              const listingId = setResult.listingId || existingListingId!;
              const channelProd = await ChannelProduct.findOneAndUpdate(
                {
                  organizationId: req.tenantId,
                  channelConnectionId: conn._id,
                  $or: [{ sku: platformVariant.sku }, { externalProductId: listingId }],
                },
                {
                  channelType: ChannelType.EBAY,
                  externalProductId: listingId,
                  externalVariantId: platformVariant.sku,
                  externalListingId: listingId,
                  title: variantTitle,
                  sku: platformVariant.sku,
                  barcode: platformVariant.barcode || '',
                  price: finalPrice,
                  inventoryQuantity: stock,
                  status: ChannelProductStatus.ACTIVE,
                  syncStatus: SyncStatus.SYNCED,
                  lastSyncedAt: new Date(),
                  rawPayload: {
                    sku: platformVariant.sku,
                    title: variantTitle,
                    price: finalPrice,
                    quantity: stock,
                    listingId,
                    offerId: setResult.offerId,
                  },
                },
                { upsert: true, new: true }
              );

              // Update mapping record strictly after receiving confirmed success response and ItemID from eBay
              const mapping = await ProductMapping.findOneAndUpdate(
                {
                  organizationId: req.tenantId,
                  canonicalVariantId: platformVariant._id,
                  channelConnectionId: conn._id,
                },
                {
                  $set: {
                    canonicalProductId: product._id,
                    canonicalVariantId: platformVariant._id,
                    channelConnectionId: conn._id,
                    channelProductId: channelProd._id,
                    channelType: ChannelType.EBAY,
                    mappingConfidence: MappingConfidence.EXACT_SKU,
                    syncPrice: true,
                    syncInventory: true,
                    priceModifier: {
                      type: 'PERCENTAGE',
                      value: feePercent,
                    },
                    status: MappingStatus.MAPPED,
                    updatedAt: new Date(),
                  },
                  $unset: {
                    unmappedAt: 1,
                    unmappedReason: 1,
                  },
                },
                { upsert: true, new: true }
              );

              createdMappings.push(mapping);
            }

            await ChannelConnection.findByIdAndUpdate(conn._id, {
              $set: { lastSyncAt: new Date() },
            }).catch(() => {});

            results.push({
              channelId: conn._id,
              channelName: conn.name,
              channelType: conn.channelType,
              status: 'SUCCESS',
              mappingsCount: createdMappings.length,
            });
          } catch (pubErr: any) {
            const rawErrors = pubErr.response?.data?.errors;
            let errorMsg = pubErr.message || 'Publishing failed';
            if (rawErrors) {
              if (typeof rawErrors === 'string') {
                errorMsg = rawErrors;
              } else if (typeof rawErrors === 'object') {
                errorMsg = JSON.stringify(rawErrors);
              }
            } else if (pubErr.response?.data?.message) {
              errorMsg = pubErr.response.data.message;
            }

            logger.error(`Failed to publish product ${product.masterSku} to ${conn.name}: ${errorMsg}`);
            results.push({
              channelId: conn._id,
              channelName: conn.name,
              channelType: conn.channelType,
              status: 'FAILED',
              error: errorMsg,
            });
          }
        } else if (conn.channelType === ChannelType.CUSTOM_STORE || String(conn.channelType).toUpperCase().includes('CUSTOM')) {
          try {
            const createdMappings: any[] = [];
            for (let i = 0; i < variants.length; i++) {
              const platformVariant = variants[i];
              const inv = inventoryItems.find(
                (invItem) =>
                  invItem.canonicalVariantId.toString() === platformVariant._id.toString()
              );
              const variantTitle =
                variants.length === 1
                  ? product.title
                  : `${product.title} - ${platformVariant.title}`;
              const stock = inv?.trackedStock || 0;

              const rawPrice = typeof platformVariant.retailPrice === 'number' && platformVariant.retailPrice > 0
                ? platformVariant.retailPrice
                : (typeof product.defaultRetailPrice === 'number' && product.defaultRetailPrice > 0 ? product.defaultRetailPrice : 0.99);
              const variantShipping = (typeof platformVariant.shippingCharge === 'number' && !isNaN(platformVariant.shippingCharge) && platformVariant.shippingCharge > 0)
                ? platformVariant.shippingCharge
                : effectiveProductShipping;
              const combinedPrice = rawPrice + variantShipping;
              const computedPrice = feePercent > 0
                ? Math.round(combinedPrice * (1 + feePercent / 100) * 100) / 100
                : combinedPrice;
              const finalPrice = Math.max(0.01, Number(computedPrice.toFixed(2)));

              const channelProd = await ChannelProduct.findOneAndUpdate(
                {
                  organizationId: req.tenantId,
                  channelConnectionId: conn._id,
                  $or: [{ sku: platformVariant.sku }, { externalVariantId: platformVariant.sku }],
                },
                {
                  channelType: conn.channelType,
                  externalProductId: String(product._id),
                  externalVariantId: platformVariant.sku,
                  title: variantTitle,
                  sku: platformVariant.sku,
                  barcode: platformVariant.barcode || '',
                  price: finalPrice,
                  inventoryQuantity: stock,
                  status: ChannelProductStatus.ACTIVE,
                  syncStatus: SyncStatus.SYNCED,
                  lastSyncedAt: new Date(),
                  rawPayload: {
                    sku: platformVariant.sku,
                    title: variantTitle,
                    price: finalPrice,
                    quantity: stock,
                    shippingCharge: variantShipping,
                  },
                },
                { upsert: true, new: true }
              );

              const mapping = await ProductMapping.findOneAndUpdate(
                {
                  organizationId: req.tenantId,
                  canonicalVariantId: platformVariant._id,
                  channelConnectionId: conn._id,
                },
                {
                  $set: {
                    canonicalProductId: product._id,
                    canonicalVariantId: platformVariant._id,
                    channelConnectionId: conn._id,
                    channelProductId: channelProd._id,
                    channelType: conn.channelType,
                    mappingConfidence: MappingConfidence.EXACT_SKU,
                    syncPrice: true,
                    syncInventory: true,
                    priceModifier: {
                      type: 'PERCENTAGE',
                      value: feePercent,
                    },
                    status: MappingStatus.MAPPED,
                    updatedAt: new Date(),
                  },
                  $unset: {
                    unmappedAt: 1,
                    unmappedReason: 1,
                  },
                },
                { upsert: true, new: true }
              );

              createdMappings.push(mapping);
            }

            await ChannelConnection.findByIdAndUpdate(conn._id, {
              $set: { lastSyncAt: new Date() },
            }).catch(() => {});

            results.push({
              channelId: conn._id,
              channelName: conn.name,
              channelType: conn.channelType,
              status: 'SUCCESS',
              mappingsCount: createdMappings.length,
            });
          } catch (customErr: any) {
            logger.error(`Failed to publish product ${product.masterSku} to custom store ${conn.name}: ${customErr.message}`);
            results.push({
              channelId: conn._id,
              channelName: conn.name,
              channelType: conn.channelType,
              status: 'FAILED',
              error: customErr.message || 'Failed to publish to custom store',
            });
          }
        }
      }

      const allFailed = results.length > 0 && results.every((r) => r.status === 'FAILED');
      if (allFailed) {
        return res.status(400).json({
          success: false,
          error: {
            message: results.map((r) => `${r.channelName}: ${r.error}`).join('; '),
            code: 'PUBLISH_FAILED',
          },
          data: { results },
        });
      }

      for (const resItem of results.filter((r) => r.status === 'SUCCESS')) {
        await NotificationService.notifyProductUploaded({
          organizationId: req.tenantId,
          productTitle: product.title,
          channelName: resItem.channelName,
          channelType: resItem.channelType,
          sku: product.masterSku,
        });
      }

      return res.json({
        success: true,
        data: {
          alreadyMapped: false,
          productId: product._id,
          title: product.title,
          results,
          message: `Successfully pushed "${product.title}" to ${results
            .filter((r) => r.status === 'SUCCESS')
            .map((r) => r.channelName)
            .join(', ')}!`,
        },
      });
    } catch (error: any) {
      logger.error('Failed to publish product:', error?.message || String(error));
      return res.status(500).json({
        success: false,
        error: { message: error?.message || 'Failed to publish product' },
      });
    }
  }

  // POST /api/v1/products/bulk-publish - Bulk map/push multiple products to selected channels
  static async bulkPublish(req: Request, res: Response) {
    try {
      const { items, productIds, channelConnectionIds, forceRepublish = true } = req.body;

      let tasks: { productId: string; targetChannelIds?: string[] }[] = [];

      if (Array.isArray(items) && items.length > 0) {
        tasks = items.map((item: any) => ({
          productId: String(item.productId),
          targetChannelIds:
            Array.isArray(item.channelConnectionIds) && item.channelConnectionIds.length > 0
              ? item.channelConnectionIds
              : Array.isArray(channelConnectionIds)
              ? channelConnectionIds
              : undefined,
        }));
      } else if (Array.isArray(productIds) && productIds.length > 0) {
        const defaultTargets =
          Array.isArray(channelConnectionIds) && channelConnectionIds.length > 0
            ? channelConnectionIds
            : undefined;
        tasks = productIds.map((pId: string) => ({
          productId: String(pId),
          targetChannelIds: defaultTargets,
        }));
      } else {
        return res.status(400).json({
          success: false,
          error: { message: 'Must provide either "items" or "productIds"' },
        });
      }

      const overallResults: any[] = [];
      let successfulCount = 0;
      let failedCount = 0;

      for (const task of tasks) {
        try {
          const fakeReq: any = {
            params: { id: task.productId },
            body: {
              channelConnectionIds: task.targetChannelIds,
              channelMarkups: req.body.channelMarkups,
              forceRepublish,
            },
            tenantId: req.tenantId,
          };

          let capturedData: any = null;
          let capturedError: any = null;
          let capturedStatus = 200;

          const fakeRes: any = {
            status: (st: number) => {
              capturedStatus = st;
              return fakeRes;
            },
            json: (payload: any) => {
              if (payload.success) {
                capturedData = payload.data;
              } else {
                capturedError = payload.error;
              }
              return fakeRes;
            },
          };

          await ProductsController.publish(fakeReq, fakeRes);

          if (capturedData && capturedStatus < 400) {
            successfulCount++;
            overallResults.push({
              productId: task.productId,
              title: capturedData.title,
              success: true,
              results: capturedData.results,
            });
          } else {
            failedCount++;
            overallResults.push({
              productId: task.productId,
              success: false,
              error: capturedError?.message || 'Publishing failed',
            });
          }
        } catch (err: any) {
          failedCount++;
          overallResults.push({
            productId: task.productId,
            success: false,
            error: err.message || 'Publishing failed',
          });
        }
      }

      if (successfulCount > 0) {
        await NotificationService.notifyProductUploaded({
          organizationId: req.tenantId,
          productTitle: `${successfulCount} Products`,
          channelName: 'Connected Channels',
          channelType: ChannelType.CUSTOM_STORE,
          count: successfulCount,
        });
      }

      return res.json({
        success: true,
        data: {
          totalProcessed: tasks.length,
          successfulCount,
          failedCount,
          results: overallResults,
          message: `Successfully mapped and pushed ${successfulCount} products!${
            failedCount > 0 ? ` (${failedCount} had errors or missing channels)` : ''
          }`,
        },
      });
    } catch (error: any) {
      logger.error('Failed to bulk publish products:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to bulk publish products' },
      });
    }
  }
}

