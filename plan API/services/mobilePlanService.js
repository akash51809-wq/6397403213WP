/**
 * Telecom Mobile Plans Database & Service
 * High-speed cached operator and circle plan engine
 */

const fs = require('fs');
const path = require('path');

const PLANS_DB_PATH = path.join(__dirname, '../data/mobile_plans.json');

// Standardized Operator Mapping (supports both numeric PlanAPI codes & letter Operator Codes)
const OPERATOR_MAP = {
  '02': 'Airtel',
  '2': 'Airtel',
  'AT': 'Airtel',
  'AIRTEL': 'Airtel',
  'BHARTI AIRTEL': 'Airtel',
  '01': 'Jio',
  '1': 'Jio',
  '11': 'Jio',
  '18': 'Jio',
  'JIO': 'Jio',
  'RELIANCE JIO': 'Jio',
  'RELIANCE JIO INFOCOMM LIMITED': 'Jio',
  '06': 'VI',
  '6': 'VI',
  '03': 'VI',
  '3': 'VI',
  'IDEA': 'VI',
  'VODAFONE': 'VI',
  'VI': 'VI',
  'VODAFONE IDEA': 'VI',
  '04': 'BSNL',
  '4': 'BSNL',
  '05': 'BSNL',
  '5': 'BSNL',
  'BSNL': 'BSNL',
  'BSNL TOPUP': 'BSNL',
  'BSNL SPECIAL': 'BSNL',
  'ATDTH': 'Airtel DTH',
  '24': 'Airtel DTH',
  'DISHTV': 'Dish TV',
  '25': 'Dish TV',
  'SUNDTH': 'Sun Direct',
  '27': 'Sun Direct',
  'TATASKY': 'Tata Sky',
  '28': 'Tata Sky',
  'VDDTH': 'Videocon D2H',
  '29': 'Videocon D2H'
};

// Standardized Circle Mapping (supports both 2-letter document codes & legacy numeric codes)
const CIRCLE_MAP = {
  // Standard 2/3-letter Circle Codes (Document Reference)
  'AP': 'Andhra Pradesh & Telangana',
  'AS': 'Assam',
  'BR': 'Bihar & Jharkhand',
  'DL': 'Delhi',
  'GJ': 'Gujarat',
  'HP': 'Himachal Pradesh',
  'HR': 'Haryana',
  'JK': 'Jammu and Kashmir',
  'KL': 'Kerala & Lakshadweep',
  'KA': 'Karnataka',
  'KO': 'Kolkata',
  'MH': 'Maharashtra & Goa',
  'MP': 'Madhya Pradesh & Chhattisgarh',
  'MU': 'Mumbai',
  'NE': 'North East',
  'OR': 'Odisha',
  'PB': 'Punjab',
  'RJ': 'Rajasthan',
  'TN': 'Tamil Nadu',
  'UE': 'Uttar Pradesh (East)',
  'UW': 'Uttar Pradesh (West)',
  'WB': 'West Bengal',
  'GB': 'Ghaziabad & Noida',
  'JH': 'Jharkhand',
  'OTH': 'All Circle',
  'CG': 'Chhattisgarh',

  // Legacy numeric & name aliases
  '10': 'Delhi',
  'DELHI': 'Delhi',
  '97': 'Uttar Pradesh (West)',
  'UP WEST': 'Uttar Pradesh (West)',
  'UTTAR PRADESH (WEST)': 'Uttar Pradesh (West)',
  '02': 'Punjab',
  'PUNJAB': 'Punjab',
  '03': 'Himachal Pradesh',
  'HIMACHAL PRADESH': 'Himachal Pradesh',
  '96': 'Haryana',
  'HARYANA': 'Haryana',
  '55': 'Jammu and Kashmir',
  'JAMMU & KASHMIR': 'Jammu and Kashmir',
  'JAMMU AND KASHMIR': 'Jammu and Kashmir',
  '54': 'Uttar Pradesh (East)',
  'UP EAST': 'Uttar Pradesh (East)',
  'UTTAR PRADESH (EAST)': 'Uttar Pradesh (East)',
  '92': 'Mumbai',
  'MUMBAI': 'Mumbai',
  '90': 'Maharashtra & Goa',
  'MAHARASHTRA': 'Maharashtra & Goa',
  'MAHARASHTRA & GOA': 'Maharashtra & Goa',
  '98': 'Gujarat',
  'GUJARAT': 'Gujarat',
  '93': 'Madhya Pradesh & Chhattisgarh',
  'MADHYA PRADESH': 'Madhya Pradesh & Chhattisgarh',
  'MADHYA PRADESH & CHHATTISGARH': 'Madhya Pradesh & Chhattisgarh',
  '70': 'Rajasthan',
  'RAJASTHAN': 'Rajasthan',
  '31': 'Kolkata',
  'KOLKATA': 'Kolkata',
  '51': 'West Bengal',
  'WEST BENGAL': 'West Bengal',
  '53': 'Odisha',
  'ORISSA': 'Odisha',
  'ODISHA': 'Odisha',
  '56': 'Assam',
  'ASSAM': 'Assam',
  '16': 'North East',
  'NORTH EAST': 'North East',
  '52': 'Bihar & Jharkhand',
  'BIHAR': 'Bihar & Jharkhand',
  'BIHAR & JHARKHAND': 'Bihar & Jharkhand',
  '06': 'Karnataka',
  'KARNATAKA': 'Karnataka',
  '40': 'Chennai',
  'CHENNAI': 'Chennai',
  '94': 'Tamil Nadu',
  'TAMIL NADU': 'Tamil Nadu',
  '95': 'Kerala & Lakshadweep',
  'KERALA': 'Kerala & Lakshadweep',
  'KERALA & LAKSHADWEEP': 'Kerala & Lakshadweep',
  '49': 'Andhra Pradesh & Telangana',
  'ANDHRA PRADESH': 'Andhra Pradesh & Telangana',
  'ANDHRA PRADESH & TELANGANA': 'Andhra Pradesh & Telangana',
  'GHAZIABAD & NOIDA': 'Ghaziabad & Noida',
  'JHARKHAND': 'Jharkhand',
  'ALL CIRCLE': 'All Circle',
  'CHHATTISGARH': 'Chhattisgarh',
  '99': 'SIKKIM',
  'SIKKIM': 'SIKKIM'
};

const DOC_OPERATORS_LIST = [
  { name: 'Airtel', code: 'AT', opCode: 'AT', serviceType: 'Mobile', slug: 'airtel' },
  { name: 'BSNL', code: 'BSNL', opCode: 'BSNL', serviceType: 'Mobile', slug: 'bsnl' },
  { name: 'JIO', code: 'JIO', opCode: 'JIO', serviceType: 'Mobile', slug: 'jio' },
  { name: 'Vi', code: 'VI', opCode: 'VI', serviceType: 'Mobile', slug: 'vi' },
  { name: 'Airtel DTH', code: 'ATDTH', opCode: 'ATDTH', serviceType: 'DTH', slug: 'airtel-dth' },
  { name: 'Dish TV', code: 'DISHTV', opCode: 'DISHTV', serviceType: 'DTH', slug: 'dish-tv' },
  { name: 'Sun Direct', code: 'SUNDTH', opCode: 'SUNDTH', serviceType: 'DTH', slug: 'sun-direct' },
  { name: 'Tata Sky', code: 'TATASKY', opCode: 'TATASKY', serviceType: 'DTH', slug: 'tata-sky' },
  { name: 'Videocon D2H', code: 'VDDTH', opCode: 'VDDTH', serviceType: 'DTH', slug: 'videocon-d2h' }
];

const DOC_CIRCLES_LIST = [
  { name: 'Andhra Pradesh & Telangana', code: 'AP', circleCode: 'AP' },
  { name: 'Assam', code: 'AS', circleCode: 'AS' },
  { name: 'Bihar & Jharkhand', code: 'BR', circleCode: 'BR' },
  { name: 'Delhi', code: 'DL', circleCode: 'DL' },
  { name: 'Gujarat', code: 'GJ', circleCode: 'GJ' },
  { name: 'Himachal Pradesh', code: 'HP', circleCode: 'HP' },
  { name: 'Haryana', code: 'HR', circleCode: 'HR' },
  { name: 'Jammu and Kashmir', code: 'JK', circleCode: 'JK' },
  { name: 'Kerala & Lakshadweep', code: 'KL', circleCode: 'KL' },
  { name: 'Karnataka', code: 'KA', circleCode: 'KA' },
  { name: 'Kolkata', code: 'KO', circleCode: 'KO' },
  { name: 'Maharashtra & Goa', code: 'MH', circleCode: 'MH' },
  { name: 'Madhya Pradesh & Chhattisgarh', code: 'MP', circleCode: 'MP' },
  { name: 'Mumbai', code: 'MU', circleCode: 'MU' },
  { name: 'North East', code: 'NE', circleCode: 'NE' },
  { name: 'Odisha', code: 'OR', circleCode: 'OR' },
  { name: 'Punjab', code: 'PB', circleCode: 'PB' },
  { name: 'Rajasthan', code: 'RJ', circleCode: 'RJ' },
  { name: 'Tamil Nadu', code: 'TN', circleCode: 'TN' },
  { name: 'Uttar Pradesh (East)', code: 'UE', circleCode: 'UE' },
  { name: 'Uttar Pradesh (West)', code: 'UW', circleCode: 'UW' },
  { name: 'West Bengal', code: 'WB', circleCode: 'WB' },
  { name: 'Ghaziabad & Noida', code: 'GB', circleCode: 'GB' },
  { name: 'Jharkhand', code: 'JH', circleCode: 'JH' },
  { name: 'All Circle', code: 'OTH', circleCode: 'OTH' },
  { name: 'Chhattisgarh', code: 'CG', circleCode: 'CG' }
];

const OPERATORS_LIST = DOC_OPERATORS_LIST.filter(op => op.serviceType === 'Mobile');

const CIRCLES_LIST = DOC_CIRCLES_LIST;

// In-memory cache
let plansCache = null;

function getSeedPlans() {
  return {
    Airtel: {
      FULLTT: [
        { rs: 155, validity: "24 Days", desc: "Calls : Truly Unlimited | Data : 1GB Total | SMS : 300 | Free Hellotunes + Wynk Music", Type: "unlimited" },
        { rs: 179, validity: "28 Days", desc: "Calls : Truly Unlimited | Data : 2GB Total | SMS : 300 | Free Hellotunes", Type: "unlimited" },
        { rs: 199, validity: "28 Days", desc: "Calls : Truly Unlimited | Data : 3GB Total | SMS : 300 | Wynk Music Free", Type: "unlimited" },
        { rs: 239, validity: "24 Days", desc: "Calls : Truly Unlimited | Data : 1GB/Day | SMS : 100/Day | Unlimited 5G Data", Type: "unlimited" },
        { rs: 265, validity: "28 Days", desc: "Calls : Truly Unlimited | Data : 1GB/Day | SMS : 100/Day | Unlimited 5G Data eligible", Type: "unlimited" },
        { rs: 299, validity: "28 Days", desc: "Calls : Truly Unlimited | Data : 1.5GB/Day | SMS : 100/Day | Unlimited 5G Data + Apollo 24|7", Type: "unlimited" },
        { rs: 349, validity: "28 Days", desc: "Calls : Truly Unlimited | Data : 1.5GB/Day | SMS : 100/Day | Unlimited 5G + Disney+ Hotstar Mobile 3 Months", Type: "ott" },
        { rs: 359, validity: "28 Days", desc: "Calls : Truly Unlimited | Data : 2GB/Day | SMS : 100/Day | Unlimited 5G + Wynk Music", Type: "unlimited" },
        { rs: 399, validity: "28 Days", desc: "Calls : Truly Unlimited | Data : 3GB/Day | SMS : 100/Day | Unlimited 5G Data + Wynk", Type: "unlimited" },
        { rs: 479, validity: "56 Days", desc: "Calls : Truly Unlimited | Data : 1.5GB/Day | SMS : 100/Day | Unlimited 5G Data", Type: "unlimited" },
        { rs: 549, validity: "56 Days", desc: "Calls : Truly Unlimited | Data : 2GB/Day | SMS : 100/Day | Unlimited 5G Data + Apollo 24|7", Type: "unlimited" },
        { rs: 719, validity: "84 Days", desc: "Calls : Truly Unlimited | Data : 1.5GB/Day | SMS : 100/Day | Unlimited 5G Data eligible", Type: "unlimited" },
        { rs: 839, validity: "84 Days", desc: "Calls : Truly Unlimited | Data : 2GB/Day | SMS : 100/Day | Unlimited 5G + Airtel Xstream Play", Type: "unlimited" },
        { rs: 999, validity: "84 Days", desc: "Calls : Truly Unlimited | Data : 2.5GB/Day | SMS : 100/Day | Unlimited 5G + Amazon Prime Membership 84 Days", Type: "ott" },
        { rs: 1499, validity: "365 Days", desc: "Calls : Truly Unlimited | Data : 24GB Total | SMS : 3600 | Annual Validity Pack", Type: "annual" },
        { rs: 2999, validity: "365 Days", desc: "Calls : Truly Unlimited | Data : 2GB/Day | SMS : 100/Day | Unlimited 5G + Wynk + Apollo 24|7", Type: "annual" },
        { rs: 3599, validity: "365 Days", desc: "Calls : Truly Unlimited | Data : 2.5GB/Day | SMS : 100/Day | Unlimited 5G + Disney+ Hotstar 1 Year", Type: "annual_ott" }
      ],
      TOPUP: [
        { rs: 10, validity: "NA", desc: "Talktime : ₹7.47 to main account balance", Type: "talktime" },
        { rs: 20, validity: "NA", desc: "Talktime : ₹14.95 to main account balance", Type: "talktime" },
        { rs: 50, validity: "NA", desc: "Talktime : ₹39.37 to main account balance", Type: "talktime" },
        { rs: 100, validity: "NA", desc: "Talktime : ₹81.75 to main account balance", Type: "talktime" },
        { rs: 500, validity: "NA", desc: "Talktime : ₹423.73 to main account balance", Type: "talktime" },
        { rs: 1000, validity: "NA", desc: "Talktime : ₹847.46 to main account balance", Type: "talktime" },
        { rs: 5000, validity: "NA", desc: "Talktime : ₹4237.29 to main account balance", Type: "talktime" }
      ],
      DATA: [
        { rs: 19, validity: "1 Day", desc: "Data : 1GB High Speed 4G/5G Data Add-on", Type: "data" },
        { rs: 29, validity: "1 Day", desc: "Data : 2GB High Speed Data Add-on", Type: "data" },
        { rs: 49, validity: "1 Day", desc: "Data : Unlimited Data from 12 AM to 6 AM (Night Unlimited)", Type: "data" },
        { rs: 65, validity: "Existing Pack", desc: "Data : 4GB Data Add-on with existing validity", Type: "data" },
        { rs: 148, validity: "Existing Pack", desc: "Data : 15GB Data Add-on + Airtel Xstream Play 28 Days", Type: "data" },
        { rs: 181, validity: "30 Days", desc: "Data : 1GB/Day Data Pack for 30 Days (30GB Total)", Type: "data" },
        { rs: 301, validity: "Existing Pack", desc: "Data : 50GB Bulk Data Add-on with Wynk Music", Type: "data" }
      ],
      SMS: [
        { rs: 10, validity: "Existing Pack", desc: "100 National SMS pack", Type: "sms" }
      ],
      Romaing: [
        { rs: 649, validity: "1 Day", desc: "500 MB Data, 100 Mins (Incoming + Outgoing), 10 SMS (US, Europe, Gulf, etc.)", Type: "international roaming" },
        { rs: 2999, validity: "10 Days", desc: "5GB Data, 200 Mins (Incoming + Outgoing), 20 SMS (Global Coverage)", Type: "international roaming" },
        { rs: 3999, validity: "30 Days", desc: "12GB Data, 500 Mins (Incoming + Outgoing), 100 SMS (180+ Countries)", Type: "international roaming" }
      ],
      FRC: [
        { rs: 299, validity: "28 Days", desc: "First Recharge Coupon: Truly Unlimited Calls + 1.5GB/Day + 100 SMS/Day", Type: "smart" }
      ],
      STV: [
        { rs: 18, validity: "28 Days", desc: "Discounted ISD calling rates to USA, UK, UAE, Canada", Type: "smart" }
      ]
    },

    Jio: {
      FULLTT: [
        { rs: 149, validity: "20 Days", desc: "Calls : Truly Unlimited | Data : 1GB/Day (20GB Total) | SMS : 100/Day | JioTV, JioCinema", Type: "unlimited" },
        { rs: 179, validity: "24 Days", desc: "Calls : Truly Unlimited | Data : 1GB/Day (24GB Total) | SMS : 100/Day | Jio Suite", Type: "unlimited" },
        { rs: 199, validity: "23 Days", desc: "Calls : Truly Unlimited | Data : 1.5GB/Day (34.5GB Total) | SMS : 100/Day | Unlimited 5G", Type: "unlimited" },
        { rs: 209, validity: "28 Days", desc: "Calls : Truly Unlimited | Data : 1GB/Day (28GB Total) | SMS : 100/Day", Type: "unlimited" },
        { rs: 239, validity: "28 Days", desc: "Calls : Truly Unlimited | Data : 1.5GB/Day (42GB Total) | SMS : 100/Day | Unlimited True 5G", Type: "unlimited" },
        { rs: 299, validity: "28 Days", desc: "Calls : Truly Unlimited | Data : 2GB/Day (56GB Total) | SMS : 100/Day | Unlimited True 5G", Type: "unlimited" },
        { rs: 349, validity: "30 Days", desc: "Calls : Truly Unlimited | Data : 2.5GB/Day | SMS : 100/Day | Unlimited True 5G Data", Type: "unlimited" },
        { rs: 399, validity: "28 Days", desc: "Calls : Truly Unlimited | Data : 3GB/Day (84GB Total) | SMS : 100/Day | Unlimited 5G Data + JioTV", Type: "unlimited" },
        { rs: 479, validity: "56 Days", desc: "Calls : Truly Unlimited | Data : 1.5GB/Day (84GB Total) | SMS : 100/Day | Unlimited True 5G", Type: "unlimited" },
        { rs: 533, validity: "56 Days", desc: "Calls : Truly Unlimited | Data : 2GB/Day (112GB Total) | SMS : 100/Day | Unlimited True 5G", Type: "unlimited" },
        { rs: 666, validity: "84 Days", desc: "Calls : Truly Unlimited | Data : 1.5GB/Day (126GB Total) | SMS : 100/Day | Unlimited True 5G", Type: "unlimited" },
        { rs: 719, validity: "84 Days", desc: "Calls : Truly Unlimited | Data : 2GB/Day (168GB Total) | SMS : 100/Day | Unlimited True 5G Data", Type: "unlimited" },
        { rs: 999, validity: "84 Days", desc: "Calls : Truly Unlimited | Data : 3GB/Day (252GB Total) | SMS : 100/Day | Hero 5G Pack", Type: "unlimited" },
        { rs: 1499, validity: "336 Days", desc: "Calls : Truly Unlimited | Data : 24GB Total | SMS : 3600 | Jio Security & Cloud", Type: "annual" },
        { rs: 2999, validity: "365 Days", desc: "Calls : Truly Unlimited | Data : 2.5GB/Day (912.5GB Total) | SMS : 100/Day | Unlimited True 5G Annual", Type: "annual" }
      ],
      TOPUP: [
        { rs: 10, validity: "NA", desc: "Talktime : ₹7.47 main balance", Type: "talktime" },
        { rs: 20, validity: "NA", desc: "Talktime : ₹14.95 main balance", Type: "talktime" },
        { rs: 50, validity: "NA", desc: "Talktime : ₹39.37 main balance", Type: "talktime" },
        { rs: 100, validity: "NA", desc: "Talktime : ₹81.75 main balance", Type: "talktime" },
        { rs: 500, validity: "NA", desc: "Talktime : ₹423.73 main balance", Type: "talktime" },
        { rs: 1000, validity: "NA", desc: "Talktime : ₹847.46 main balance", Type: "talktime" }
      ],
      DATA: [
        { rs: 15, validity: "Base Pack", desc: "Data : 1GB High Speed 4G/5G Data Add-on", Type: "data" },
        { rs: 25, validity: "Base Pack", desc: "Data : 2GB High Speed Data Add-on", Type: "data" },
        { rs: 61, validity: "Base Pack", desc: "Data : 6GB 5G Upgrade Pack for unlimited 5G", Type: "data" },
        { rs: 121, validity: "Base Pack", desc: "Data : 12GB High Speed Data Voucher", Type: "data" },
        { rs: 222, validity: "Base Pack", desc: "Data : 50GB Football / Cricket Special Data Booster", Type: "data" }
      ],
      SMS: null,
      Romaing: [
        { rs: 1101, validity: "28 Days", desc: "International Roaming Standard Pay-As-You-Go IR Pack with ₹933.05 Talktime", Type: "international roaming" },
        { rs: 2875, validity: "7 Days", desc: "Unlimited Incoming + 100 Mins Outgoing + 250MB/Day Data for 7 Days (Global)", Type: "international roaming" }
      ],
      FRC: [],
      STV: [
        { rs: 501, validity: "28 Days", desc: "ISD calling pack with ₹424.58 talktime and 50MB data", Type: "smart" }
      ]
    },

    VI: {
      FULLTT: [
        { rs: 155, validity: "24 Days", desc: "Calls : Truly Unlimited | Data : 1GB Total | SMS : 300 | VI Movies & TV", Type: "unlimited" },
        { rs: 179, validity: "28 Days", desc: "Calls : Truly Unlimited | Data : 2GB Total | SMS : 300 | VI Movies & TV Basic", Type: "unlimited" },
        { rs: 199, validity: "28 Days", desc: "Calls : Truly Unlimited | Data : 3GB Total | SMS : 300", Type: "unlimited" },
        { rs: 239, validity: "24 Days", desc: "Calls : Truly Unlimited | Data : 1GB/Day | SMS : 100/Day | VI Hero Binge All Night (12AM-6AM Free Data)", Type: "unlimited" },
        { rs: 299, validity: "28 Days", desc: "Calls : Truly Unlimited | Data : 1.5GB/Day | SMS : 100/Day | Binge All Night + Weekend Data Rollover", Type: "unlimited" },
        { rs: 359, validity: "28 Days", desc: "Calls : Truly Unlimited | Data : 2GB/Day | SMS : 100/Day | Binge All Night + Weekend Rollover + Data Delight 2GB", Type: "unlimited" },
        { rs: 479, validity: "56 Days", desc: "Calls : Truly Unlimited | Data : 1.5GB/Day | SMS : 100/Day | Binge All Night (12 AM - 6 AM Unlimited)", Type: "unlimited" },
        { rs: 719, validity: "84 Days", desc: "Calls : Truly Unlimited | Data : 1.5GB/Day | SMS : 100/Day | Binge All Night + Weekend Rollover", Type: "unlimited" },
        { rs: 839, validity: "84 Days", desc: "Calls : Truly Unlimited | Data : 2GB/Day | SMS : 100/Day | Disney+ Hotstar 3 Months + Binge All Night", Type: "ott" },
        { rs: 1799, validity: "365 Days", desc: "Calls : Truly Unlimited | Data : 24GB Total | SMS : 3600 | Annual Validity Saver", Type: "annual" },
        { rs: 2899, validity: "365 Days", desc: "Calls : Truly Unlimited | Data : 1.5GB/Day | SMS : 100/Day | Binge All Night + Weekend Data Rollover 365 Days", Type: "annual" }
      ],
      TOPUP: [
        { rs: 10, validity: "NA", desc: "Talktime : ₹7.47", Type: "talktime" },
        { rs: 20, validity: "NA", desc: "Talktime : ₹14.95", Type: "talktime" },
        { rs: 50, validity: "NA", desc: "Talktime : ₹39.37", Type: "talktime" },
        { rs: 100, validity: "NA", desc: "Talktime : ₹81.75", Type: "talktime" },
        { rs: 500, validity: "NA", desc: "Talktime : ₹423.73", Type: "talktime" },
        { rs: 1000, validity: "NA", desc: "Talktime : ₹847.46", Type: "talktime" }
      ],
      DATA: [
        { rs: 19, validity: "1 Day", desc: "Data : 1GB Data for 24 Hours", Type: "data" },
        { rs: 24, validity: "1 Hour", desc: "Data : Unlimited Data for 1 Hour SuperHour", Type: "data" },
        { rs: 39, validity: "3 Days", desc: "Data : 3GB High Speed Data Pack", Type: "data" },
        { rs: 75, validity: "7 Days", desc: "Data : 6GB Data Pack", Type: "data" },
        { rs: 118, validity: "28 Days", desc: "Data : 12GB Data Add-on", Type: "data" }
      ],
      SMS: null,
      Romaing: [
        { rs: 599, validity: "1 Day", desc: "International Roaming 500MB Data + 100 Mins (Incoming/Outgoing) + 10 SMS", Type: "international roaming" }
      ],
      FRC: [],
      STV: []
    },

    BSNL: {
      FULLTT: [
        { rs: 107, validity: "35 Days", desc: "Calls : 200 Mins Free Calls | Data : 3GB Total | BSNL Default Tunes", Type: "validity" },
        { rs: 153, validity: "26 Days", desc: "Calls : Truly Unlimited Local/STD | Data : 1GB/Day | SMS : 100/Day", Type: "unlimited" },
        { rs: 197, validity: "70 Days", desc: "Calls : Truly Unlimited (First 18 Days) | Data : 2GB/Day (First 18 Days) | 70 Days Validity", Type: "validity" },
        { rs: 199, validity: "30 Days", desc: "Calls : Truly Unlimited Local/STD | Data : 2GB/Day | SMS : 100/Day", Type: "unlimited" },
        { rs: 249, validity: "45 Days", desc: "Calls : Truly Unlimited Local/STD | Data : 2GB/Day | SMS : 100/Day", Type: "unlimited" },
        { rs: 397, validity: "150 Days", desc: "Calls : Truly Unlimited (First 30 Days) | Data : 2GB/Day (First 30 Days) | 150 Days Long Validity", Type: "validity" },
        { rs: 485, validity: "82 Days", desc: "Calls : Truly Unlimited Local/STD | Data : 1.5GB/Day | SMS : 100/Day", Type: "unlimited" },
        { rs: 599, validity: "84 Days", desc: "Calls : Truly Unlimited Local/STD | Data : 3GB/Day | SMS : 100/Day | Free Night Data (12 AM - 5 AM)", Type: "unlimited" },
        { rs: 797, validity: "300 Days", desc: "Calls : Truly Unlimited (First 60 Days) | Data : 2GB/Day (First 60 Days) | 300 Days Plan Extension", Type: "annual" },
        { rs: 1999, validity: "365 Days", desc: "Calls : Truly Unlimited Local/STD | Data : 600GB High Speed Data | SMS : 100/Day | 365 Days Annual", Type: "annual" },
        { rs: 2399, validity: "395 Days", desc: "Calls : Truly Unlimited Local/STD | Data : 2GB/Day | SMS : 100/Day | 395 Days Super Annual Pack", Type: "annual" }
      ],
      TOPUP: [
        { rs: 10, validity: "NA", desc: "Talktime : ₹7.47 main account balance", Type: "talktime" },
        { rs: 20, validity: "NA", desc: "Talktime : ₹14.95 main account balance", Type: "talktime" },
        { rs: 50, validity: "NA", desc: "Talktime : ₹39.37 main account balance", Type: "talktime" },
        { rs: 100, validity: "NA", desc: "Talktime : ₹81.75 main account balance", Type: "talktime" },
        { rs: 220, validity: "NA", desc: "Full Talktime ₹220 offer", Type: "talktime" },
        { rs: 500, validity: "NA", desc: "Talktime : ₹423.73 main account balance", Type: "talktime" },
        { rs: 1100, validity: "NA", desc: "Full Talktime ₹1100 offer", Type: "talktime" }
      ],
      DATA: [
        { rs: 16, validity: "1 Day", desc: "Data : 2GB High Speed Data Mini Pack", Type: "data" },
        { rs: 94, validity: "30 Days", desc: "Data : 3GB Data + 200 Mins Calling Pack", Type: "data" },
        { rs: 98, validity: "22 Days", desc: "Data : 2GB/Day High Speed Data Pack (44GB Total)", Type: "data" },
        { rs: 151, validity: "28 Days", desc: "Data : 40GB Zing Work-From-Home Special Data Pack", Type: "data" }
      ],
      SMS: null,
      Romaing: [],
      FRC: [],
      STV: [
        { rs: 18, validity: "2 Days", desc: "Special Tariff Voucher: Unlimited On-Net calling for 2 days", Type: "smart" }
      ]
    }
  };
}

function loadPlansDb() {
  if (plansCache) return plansCache;
  try {
    if (fs.existsSync(PLANS_DB_PATH)) {
      const data = fs.readFileSync(PLANS_DB_PATH, 'utf8');
      plansCache = JSON.parse(data);
      return plansCache;
    }
  } catch (e) {
    console.error('Error reading mobile_plans.json:', e);
  }

  // Seed default database
  plansCache = getSeedPlans();
  try {
    const dir = path.dirname(PLANS_DB_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(PLANS_DB_PATH, JSON.stringify(plansCache, null, 2), 'utf8');
  } catch (err) {
    console.error('Error saving seeded mobile_plans.json:', err);
  }
  return plansCache;
}

/**
 * Fetch plans by Operator Code and Circle Code
 * Supports exact PlanAPI param codes or names
 */
function fetchOperatorPlans(opKey, circleKey) {
  const db = loadPlansDb();

  const normalizedOp = OPERATOR_MAP[String(opKey || '').trim().toUpperCase()] || OPERATOR_MAP[String(opKey || '').trim()] || 'Airtel';
  const normalizedCircle = CIRCLE_MAP[String(circleKey || '').trim().toUpperCase()] || CIRCLE_MAP[String(circleKey || '').trim()] || 'Rajasthan';

  const operatorPlans = db[normalizedOp] || {};

  return {
    operator: normalizedOp,
    circle: normalizedCircle,
    plans: operatorPlans
  };
}

module.exports = {
  fetchOperatorPlans,
  OPERATORS_LIST,
  CIRCLES_LIST,
  DOC_OPERATORS_LIST,
  DOC_CIRCLES_LIST,
  OPERATOR_MAP,
  CIRCLE_MAP
};
