// Display labels only. Keys and fingerprints establish identity, not these names.
const words = (text) => Object.freeze(text.trim().split(/\s+/));
export const TITLES = words(`
Mr Mrs Ms Mx Sir Dame Lord Lady
Dr Prof Capt Chief Coach Duke Count Baron
`);
// 512 familiar single words, each at most eight letters.
export const MIDDLE_WORDS = words(`
Beach Park Garden Forest River Lake Hill Valley
Island Village Town City Farm Field Port Bay
Coast Bridge Road Trail Home Cabin Camp Tower
Castle Square Market Station Street Cafe Mountain Desert
Sun Moon Star Sky Cloud Rain Snow Wind
Storm Rainbow Fog Ice Frost Thunder Breeze Light
Dawn Morning Noon Evening Night Day Spring Summer
Autumn Winter Today Tomorrow Sunrise Sunset Weekend Holiday
Leaf Root Branch Seed Flower Grass Tree Wood
Bamboo Palm Pine Maple Willow Fruit Nut Oak
Apple Banana Quay Peach Pear Plum Cherry Grape
Lemon Lime Mango Melon Kiwi Coconut Berry Carrot
Potato Tomato Onion Pumpkin Pepper Corn Bean Pea
Olive Garlic Ginger Mushroom Lettuce Cabbage Broccoli Rice
Pasta Noodle Pizza Bread Toast Sandwich Soup Salad
Cheese Butter Cream Yogurt Egg Honey Salt Sugar
Jam Jelly Cookie Cake Pie Candy Caramel Toffee
Donut Muffin Pancake Waffle Pudding Brownie Tea Coffee
Cocoa Milk Juice Water Lemonade Soda Smoothie Shake
Syrup Dessert Popcorn Biscuit Almond Walnut Peanut Cashew
Oat Wheat Barley Flour Spice Mustard Vanilla Cinnamon
Basil Mint Herb Sauce Stone Rock Sand Clay
Glass Steel Slope Cape Copper Cotton Wool Silk
Paper Rubber Plastic Marble Music Song Note Tune
Beat Rhythm Piano Guitar Drum Bell Flute Violin
Trumpet Harp Horn Whistle Paint Brush Pencil Crayon
Chalk Ink Canvas Sketch Picture Photo Colour Flag
Poster Print Frame Ribbon Ball Doll Teddy Puzzle
Toy Domino Blocks Bubble Kite Balloon Rocket Robot
Top Pinwheel Spinner Lantern Football Tennis Cricket Hockey
Golf Rugby Baseball Skate Racket Helmet Net Goal
Trophy Shirt Jacket Coat Sweater Dress Skirt Jeans
Shorts Socks Shoes Boots Slippers Scarf Gloves Hat
Cap Button Zip Pocket Belt Collar Bow Tie
Lace Watch Ring Bracelet Necklace Crown Badge Bead
Pearl Chair Table Sofa Bed Pillow Blanket Carpet
Curtain Lamp Clock Mirror Shelf Basket Box Cupboard
Drawer Cup Mug Bowl Plate Spoon Fork Pan
Pot Kettle Bottle Jar Tray Towel Sponge Napkin
Teapot Hammer Screw Nail Bolt Wheel Rope String
Tape Ruler Ladder Bucket Broom Mop Hook Handle
Lock Bike Bus Car Train Tram Truck Taxi
Scooter Boat Ship Canoe Ferry Plane Glider Sail
Compass Wave Sailboat Raft Anchor Shell Gulf Pebble
Stream Pond Pool Fountain Canal Shop Hotel Cinema
Museum Library School Hospital Bank Postbox Bakery Garage
Theatre Office Studio Book Page Story Letter Word
Number Map Atlas Notebook Folder Eraser Sticker Stamp
Calendar Diary Phone Camera Radio Screen Keyboard Mouse
Tablet Laptop Battery Charger Cable Remote Switch Speaker
Video Bee Beetle Ladybug Ant Duck Snail Firefly
Spider Worm Dragon Feather Wing Smile Laugh Hug
Kiss Wish Dream Hope Love Peace Joy Luck
Gift Party Picnic Dance Parade Circle Triangle Diamond
Heart Oval Cube Sphere Starfish Raindrop Sunbeam Moonbeam
Fire Candle Jungle Land Ocean Sea Nest Hive
Den Cave Log Bark Twig Pinecone Petal Blossom
Daisy Rose Lily Tulip Lotus Path Gate Fence
Roof Door Window Wall Floor Ceiling Balcony Porch
Stair Family Friend Baby Child Parent Sister Brother
Cousin Buddy Partner Helper Guest Host Team Group
Club Chef Baker Artist Cove Glen Grove Brook
Creek Ridge Peak Cliff Dune Marsh Reef Bluff
Dock Pier Fort Vale Meadow Heath Moor Isle
`);
