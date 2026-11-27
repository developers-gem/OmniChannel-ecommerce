import path from 'path';
import dotenv from 'dotenv';

// Load environment variables from services/api/.env
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

import { connectDatabase, disconnectDatabase } from '../database';
import {
  User,
  Organization,
  Membership,
  ChannelConnection,
  CanonicalProduct,
  ProductVariant,
  ChannelProduct,
  ProductMapping,
  InventoryItem,
  InventoryAllocation,
  InventoryMovement,
  Order,
  OrderLine,
  Fulfillment,
  FinancialTransaction,
  ProductCostHistory,
  CsvImportJob,
  SyncJob,
  WebhookEvent,
  Notification,
  AuditLog,
} from '../database/models';
import { ChannelType } from '@multichannel/shared';
import { EbayService } from '../services/ebay.service';

const TARGET_EMAIL = 'multichannel-store@gmail.com';

async function runCleanup() {
  console.log('====================================================');
  console.log(' DATABASE CLEANUP SCRIPT');
  console.log(` Target User to Keep: ${TARGET_EMAIL}`);
  console.log(' All other users and their data will be deleted.');
  console.log(' All eBay data for the target user will also be deleted.');
  console.log('====================================================\n');

  try {
    await connectDatabase();

    // 1. Find target user
    const targetUser = await User.findOne({
      email: { $regex: new RegExp(`^${TARGET_EMAIL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
    });

    if (!targetUser) {
      console.error(`[ABORT] Target user with email "${TARGET_EMAIL}" was NOT found in the database.`);
      console.error('No changes were made. Please check the email and try again.');
      await disconnectDatabase();
      process.exit(1);
    }

    console.log(`[FOUND] Target User: "${targetUser.firstName} ${targetUser.lastName}" (ID: ${targetUser._id}, Email: ${targetUser.email})`);

    // 2. Find target user's organizations via memberships
    const userMemberships = await Membership.find({ userId: targetUser._id });
    const keepOrgIds = userMemberships.map((m) => m.organizationId);

    const keptOrgs = await Organization.find({ _id: { $in: keepOrgIds } });
    console.log(`[KEEP] Preserved Organizations for ${TARGET_EMAIL}:`);
    for (const org of keptOrgs) {
      console.log(`   - Org ID: ${org._id} | Name: "${org.name}" | Slug: "${org.slug}"`);
    }

    // 3. Find other users and other organizations to purge
    const otherUsers = await User.find({ _id: { $ne: targetUser._id } });
    const otherUserIds = otherUsers.map((u) => u._id);

    const otherOrgs = await Organization.find({ _id: { $nin: keepOrgIds } });
    const otherOrgIds = otherOrgs.map((o) => o._id);

    console.log(`\n[DISCOVERED] Redundant entities to remove:`);
    console.log(`   - Redundant Users: ${otherUsers.length}`);
    for (const u of otherUsers) {
      console.log(`     * ${u.email} (ID: ${u._id})`);
    }
    console.log(`   - Redundant Organizations: ${otherOrgs.length}`);
    for (const o of otherOrgs) {
      console.log(`     * "${o.name}" (ID: ${o._id})`);
    }

    // 4. Delete redundant users and organizations data
    console.log('\n--- Purging redundant users and their associated data ---');

    const resUsers = await User.deleteMany({ _id: { $in: otherUserIds } });
    console.log(`Deleted Users: ${resUsers.deletedCount}`);

    const resMemberships = await Membership.deleteMany({
      $or: [
        { userId: { $in: otherUserIds } },
        { organizationId: { $in: otherOrgIds } },
      ],
    });
    console.log(`Deleted Memberships: ${resMemberships.deletedCount}`);

    const resOrgs = await Organization.deleteMany({ _id: { $in: otherOrgIds } });
    console.log(`Deleted Organizations: ${resOrgs.deletedCount}`);

    const resConnections = await ChannelConnection.deleteMany({ organizationId: { $in: otherOrgIds } });
    console.log(`Deleted Channel Connections (other orgs): ${resConnections.deletedCount}`);

    const resChProd = await ChannelProduct.deleteMany({ organizationId: { $in: otherOrgIds } });
    console.log(`Deleted Channel Products (other orgs): ${resChProd.deletedCount}`);

    const resMappings = await ProductMapping.deleteMany({ organizationId: { $in: otherOrgIds } });
    console.log(`Deleted Product Mappings (other orgs): ${resMappings.deletedCount}`);

    const resCanonProd = await CanonicalProduct.deleteMany({ organizationId: { $in: otherOrgIds } });
    console.log(`Deleted Canonical Products (other orgs): ${resCanonProd.deletedCount}`);

    const resVariants = await ProductVariant.deleteMany({ organizationId: { $in: otherOrgIds } });
    console.log(`Deleted Product Variants (other orgs): ${resVariants.deletedCount}`);

    const resInvItems = await InventoryItem.deleteMany({ organizationId: { $in: otherOrgIds } });
    console.log(`Deleted Inventory Items (other orgs): ${resInvItems.deletedCount}`);

    const resInvAlloc = await InventoryAllocation.deleteMany({ organizationId: { $in: otherOrgIds } });
    console.log(`Deleted Inventory Allocations (other orgs): ${resInvAlloc.deletedCount}`);

    const resInvMove = await InventoryMovement.deleteMany({ organizationId: { $in: otherOrgIds } });
    console.log(`Deleted Inventory Movements (other orgs): ${resInvMove.deletedCount}`);

    const resOrders = await Order.deleteMany({ organizationId: { $in: otherOrgIds } });
    console.log(`Deleted Orders (other orgs): ${resOrders.deletedCount}`);

    const resOrderLines = await OrderLine.deleteMany({ organizationId: { $in: otherOrgIds } });
    console.log(`Deleted Order Lines (other orgs): ${resOrderLines.deletedCount}`);

    const resFulfill = await Fulfillment.deleteMany({ organizationId: { $in: otherOrgIds } });
    console.log(`Deleted Fulfillments (other orgs): ${resFulfill.deletedCount}`);

    const resFinances = await FinancialTransaction.deleteMany({ organizationId: { $in: otherOrgIds } });
    console.log(`Deleted Financial Transactions (other orgs): ${resFinances.deletedCount}`);

    const resCostHist = await ProductCostHistory.deleteMany({ organizationId: { $in: otherOrgIds } });
    console.log(`Deleted Cost History (other orgs): ${resCostHist.deletedCount}`);

    const resCsv = await CsvImportJob.deleteMany({ organizationId: { $in: otherOrgIds } });
    console.log(`Deleted CSV Import Jobs (other orgs): ${resCsv.deletedCount}`);

    const resSync = await SyncJob.deleteMany({ organizationId: { $in: otherOrgIds } });
    console.log(`Deleted Sync Jobs (other orgs): ${resSync.deletedCount}`);

    const resWebhooks = await WebhookEvent.deleteMany({ organizationId: { $in: otherOrgIds } });
    console.log(`Deleted Webhook Events (other orgs): ${resWebhooks.deletedCount}`);

    const resNotif = await Notification.deleteMany({ organizationId: { $in: otherOrgIds } });
    console.log(`Deleted Notifications (other orgs): ${resNotif.deletedCount}`);

    const resAudit = await AuditLog.deleteMany({ organizationId: { $in: otherOrgIds } });
    console.log(`Deleted Audit Logs (other orgs): ${resAudit.deletedCount}`);

    // 5. Delete all eBay data for the preserved user/organization
    console.log('\n--- Purging eBay data for the preserved user organization ---');

    // Find eBay connections for kept orgs
    const ebayConnections = await ChannelConnection.find({
      organizationId: { $in: keepOrgIds },
      channelType: ChannelType.EBAY,
    });
    console.log(`Found ${ebayConnections.length} eBay connections for ${TARGET_EMAIL}.`);

    // Best effort: end active eBay listings on eBay before purging database records
    for (const conn of ebayConnections) {
      try {
        console.log(`Ending active eBay listings on ${conn.name}...`);
        const { host, token } = await EbayService.getValidCredentials(conn);
        const { siteId } = EbayService.resolveMarketplace(conn);
        const ebayChannelProds = await ChannelProduct.find({
          organizationId: { $in: keepOrgIds },
          channelConnectionId: conn._id,
        });

        for (const cp of ebayChannelProds) {
          const rawListing = cp.externalListingId || cp.externalProductId || cp.rawPayload?.listingId || cp.sku;
          const listingId = String(rawListing || '').match(/\d{9,14}/)?.[0];
          const sku = cp.sku || String(cp.externalListingId || cp.externalProductId || 'UNKNOWN');
          if (listingId) {
            await EbayService.deleteInventoryItem(host, token, sku, listingId, siteId).catch(() => {});
          }
        }
      } catch (err: any) {
        console.warn(`[Warning] Could not reach eBay API to end listings on ${conn.name}: ${err.message}`);
      }
    }

    // Delete eBay ChannelConnections
    const resEbayConns = await ChannelConnection.deleteMany({
      organizationId: { $in: keepOrgIds },
      channelType: ChannelType.EBAY,
    });
    console.log(`Deleted eBay ChannelConnections: ${resEbayConns.deletedCount}`);

    // Delete eBay ChannelProducts
    const resEbayChProds = await ChannelProduct.deleteMany({
      organizationId: { $in: keepOrgIds },
      channelType: ChannelType.EBAY,
    });
    console.log(`Deleted eBay ChannelProducts: ${resEbayChProds.deletedCount}`);

    // Delete eBay ProductMappings
    const resEbayMappings = await ProductMapping.deleteMany({
      organizationId: { $in: keepOrgIds },
      channelType: ChannelType.EBAY,
    });
    console.log(`Deleted eBay ProductMappings: ${resEbayMappings.deletedCount}`);

    // Delete eBay-only imported canonical products (e.g. tagged eBay or starting with EBAY-)
    const ebayCanonicalProducts = await CanonicalProduct.find({
      organizationId: { $in: keepOrgIds },
      $or: [
        { tags: { $in: ['eBay', 'ebay', 'EBAY'] } },
        { masterSku: { $regex: /^EBAY-/i } },
        { title: { $regex: /^(eBay Item|EBAY-)/i } },
      ],
    });

    const ebayCanonicalIds = ebayCanonicalProducts.map((p) => p._id);
    if (ebayCanonicalIds.length > 0) {
      console.log(`Found ${ebayCanonicalIds.length} eBay-specific canonical products to delete.`);
      const ebayVariants = await ProductVariant.find({ canonicalProductId: { $in: ebayCanonicalIds } });
      const ebayVariantIds = ebayVariants.map((v) => v._id);

      await InventoryItem.deleteMany({ canonicalVariantId: { $in: ebayVariantIds } });
      await InventoryMovement.deleteMany({ canonicalVariantId: { $in: ebayVariantIds } });
      await ProductCostHistory.deleteMany({ canonicalVariantId: { $in: ebayVariantIds } });
      await ProductMapping.deleteMany({ canonicalProductId: { $in: ebayCanonicalIds } });
      await ProductVariant.deleteMany({ canonicalProductId: { $in: ebayCanonicalIds } });
      const resEbayCan = await CanonicalProduct.deleteMany({ _id: { $in: ebayCanonicalIds } });
      console.log(`Deleted eBay-specific Canonical Products: ${resEbayCan.deletedCount}`);
    }

    // Clear any residual eBay notifications or sync jobs
    await Notification.deleteMany({
      organizationId: { $in: keepOrgIds },
      channelType: ChannelType.EBAY,
    });
    await SyncJob.deleteMany({
      organizationId: { $in: keepOrgIds },
      channelType: ChannelType.EBAY,
    });

    console.log('\n====================================================');
    console.log(' CLEANUP COMPLETED SUCCESSFULLY');
    console.log(` Preserved User: ${targetUser.email}`);
    console.log(` Preserved Organizations: ${keptOrgs.map((o) => o.name).join(', ')}`);
    console.log(' All redundant users, organizations, and all eBay data have been removed.');
    console.log('====================================================\n');
  } catch (error: any) {
    console.error('[ERROR] Cleanup failed:', error);
  } finally {
    await disconnectDatabase();
    process.exit(0);
  }
}

runCleanup();
